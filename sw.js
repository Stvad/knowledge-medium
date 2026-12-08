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
		buildId: "a85d49b0d664-4583567e",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"feab1c5c033c6711\",\"/knowledge-medium/index.html\":\"feab1c5c033c6711\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"aecd838431901431\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-C68QanCC.js\":\"aaa165fc3c1c4ff3\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"b65881663794c64a\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CiPZIqOx.js\":\"92c009a5e319e140\",\"/knowledge-medium/chunks/FacadeVFS-Cbfq7yv3.js\":\"aea080e54dd27dd0\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Bk01IoKl.js\":\"e99c06b213269499\",\"/knowledge-medium/chunks/MemoryVFS-B64ugqXb.js\":\"b38c2ea7982acda5\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Ccna_qR7.js\":\"9b6ece177393c9ea\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-B-D-E0MT.js\":\"039acdc54f6dbf4c\",\"/knowledge-medium/chunks/Preview-BvuLT9oJ.js\":\"16e15e47142b0878\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DI-ChA9e.js\":\"66768d894f6e3278\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-CUSx_DjK.js\":\"a49ab9bd9b32d281\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-B-joaqlD.js\":\"867dffb7cc2cb905\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-CSK6uZlY.js\":\"bcd468a272e29702\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-6QHYONi6.js\":\"c4ad6f93e62ca4d9\",\"/knowledge-medium/chunks/react-BKOhivnI.js\":\"41f0d0825d077510\",\"/knowledge-medium/chunks/react-BVhCgeAX.js\":\"09b390a7a9fffea4\",\"/knowledge-medium/chunks/react-CT5kxZ2h.js\":\"8cec75d02121f9fe\",\"/knowledge-medium/chunks/react-Cst4jUUQ.js\":\"3b68b94526c092c7\",\"/knowledge-medium/chunks/react-Cvwd2oXI.js\":\"bdc708dea4dca10a\",\"/knowledge-medium/chunks/react-Cy1X-4Ke.js\":\"26de0058be65ad5d\",\"/knowledge-medium/chunks/react-DcgXgVk5.js\":\"392d385b404040e6\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-iLcqCw0q.js\":\"070866871556626a\",\"/knowledge-medium/chunks/react-dom-server.browser.production-wV58bUlS.js\":\"063647a2ac740d34\",\"/knowledge-medium/chunks/react-dom-server.edge.production-Bfx966DS.js\":\"e6627277dc516480\",\"/knowledge-medium/chunks/server.browser-CwspjrSQ.js\":\"278e85dabdc902b5\",\"/knowledge-medium/chunks/textarea-DtcjmkHa.js\":\"baf40ac82af617a4\",\"/knowledge-medium/chunks/ui-CvBN-sUO.js\":\"612795c46fb948a9\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"9b63e9590cc5e77b\",\"/knowledge-medium/src/appUpdate.js\":\"89532f4dee9ffa73\",\"/knowledge-medium/src/appVersion.js\":\"4b63ab412f2a4247\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"25769107e75faeda\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"4d85bb886c355bea\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"806a575e19e4b56d\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"7a29980841dc2856\",\"/knowledge-medium/src/components/BlockComponent.js\":\"f4b6c3405c677d6a\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"b1023b771eb89e3b\",\"/knowledge-medium/src/components/BlockEditor.js\":\"0b579b6d5c6c85cb\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"141b4e02a27a07ea\",\"/knowledge-medium/src/components/BlockProperties.js\":\"a0df1f78892fc295\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"110084326372c1ed\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"2509174296922a56\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"a57d854d5c9c877c\",\"/knowledge-medium/src/components/DividerHandle.js\":\"34119c355f28bb8e\",\"/knowledge-medium/src/components/DraftEditor.js\":\"02cc437e9922749e\",\"/knowledge-medium/src/components/GutterPill.js\":\"6fc4b80e75b0845f\",\"/knowledge-medium/src/components/Header.js\":\"ee68c3463c284034\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"cc2ffb44382db101\",\"/knowledge-medium/src/components/Login.js\":\"5cb718774e9edcf4\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"840377918dc5f29b\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"8000281112576dc2\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"fad266ca9c41eb78\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"6d76922e015d9f63\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"6069f15e06d7233c\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"60f90368335758d4\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"3970a853df5a20ce\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"22cadaef4e997cd2\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"6e4e045e2a3c0a7b\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"f91a5137def00b9a\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"f19188e0907c4038\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"fcd9a0f03ea20854\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"610060cf4dafb266\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"c9d6703548cece28\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"a29a90d219a7d4b2\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"e11d9dfbc5bf94ca\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"33a6ce7b344c0f2c\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"c394e54c4935a32c\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"2362e2f566f70e3f\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"7bcd3f9d348605ae\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"0ba56716d22d70fa\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"8f73053ac0487d9c\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"a6af8af0f7c2aef9\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"cea1f6728f649edb\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"363751f656201611\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"24ab9d358ec8c251\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"b6b703002ec0f72f\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"22c54e4cc846084c\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"e6c426f112756f3a\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"eb619d8e72ff0def\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"2587c55377cab861\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"6b6e637dc18f6abc\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"3086a63a566228c6\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"cf41cff85cc18aef\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"181c4a3599e441bc\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"a50b868dc1e5a86b\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"1d0a4bab8cad3e97\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"61326022db353138\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"86b242f9fa0d5d84\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"66877326392dd9a6\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"2618f08b1924a0ee\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"0341bdc32c79bb49\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"e0c82d8ab2bbe16f\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"3397619660950bf4\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"68ebe7cd12dd58b5\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"4454ec5b0f0c34f3\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"6951a195a1418b81\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"15db04b83c441f3b\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"b338d2ab9b04c0b8\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"6bdc4c87301d0094\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"cd8d948beab7e2bf\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"2a72caea3e0f76fa\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"76ca5459ee41babb\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"13931bbe1551d123\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"04fc3e3a84d58061\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"819d197eabfab2ca\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"f1962f607c5beb13\",\"/knowledge-medium/src/components/ui/button.js\":\"d9b5dee1f043fda7\",\"/knowledge-medium/src/components/ui/card.js\":\"f870147aea88b407\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"47e269e9cbb12d98\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"b1015f11d274fbc6\",\"/knowledge-medium/src/components/ui/command.js\":\"d12d8533ebbbc8ce\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"2b050049056ba39c\",\"/knowledge-medium/src/components/ui/dialog.js\":\"2daba47a1f7629de\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"7c8e006c40904367\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"a94915ed0bb46ea4\",\"/knowledge-medium/src/components/ui/index.js\":\"25cf0c0cfed5dbbd\",\"/knowledge-medium/src/components/ui/input.js\":\"0c20692e04f28b1c\",\"/knowledge-medium/src/components/ui/kbd.js\":\"80e970b3a7a89061\",\"/knowledge-medium/src/components/ui/label.js\":\"b0d860d0c8a06f1c\",\"/knowledge-medium/src/components/ui/textarea.js\":\"4afe055b1afbb34a\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"3c42565acb5c1a76\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"681b194d52061098\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"808ef95195206e6a\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"4b74b4135f09e759\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"773082ec822dc252\",\"/knowledge-medium/src/components/util/error.js\":\"8cf45e596fb5adc3\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"92d465c34f24080b\",\"/knowledge-medium/src/components/util/suspense.js\":\"03a2ed00f2669408\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"8f03c898eb1785e8\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"ff7260bf217cb189\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"97ac03c34436be70\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"bede4b08fc76708f\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"2c5baa1c512318b6\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"6b3cb74bc2788118\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"146e46a80e415e62\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"c379611323536afa\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"7c83b4121cee6728\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"e238c96b802cb33f\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"ac51c8f1cb54ad68\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"525cd168bb48fb12\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"2e6ca362fe4db29a\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"59d01260456e2278\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"5322e704bf831b35\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"d241eb0f302bb4e2\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"473e6333b66a7851\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"7bec86835cfbb8b6\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"1de0c97a00433d8e\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"9e90da0c3a9fb33a\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"abb6e72117ba655d\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"3f9b92a28f6804c8\",\"/knowledge-medium/src/context/block.js\":\"92ccc0b872d469bb\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"7941c2c02975b8e1\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"fe653d8f9ed67f09\",\"/knowledge-medium/src/context/repo.js\":\"22eeb6694a234348\",\"/knowledge-medium/src/data/aliasClaim.js\":\"0bb73e3a5462c9d1\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"7268b37fab125571\",\"/knowledge-medium/src/data/api/blockData.js\":\"b70349462e4fc676\",\"/knowledge-medium/src/data/api/blockType.js\":\"98a5b3f10ccf7832\",\"/knowledge-medium/src/data/api/changeScope.js\":\"1e0549f3afeced13\",\"/knowledge-medium/src/data/api/codecs.js\":\"611ed0746a0375d8\",\"/knowledge-medium/src/data/api/derivedData.js\":\"bafc115e260ad2f5\",\"/knowledge-medium/src/data/api/errors.js\":\"c2dd429589934347\",\"/knowledge-medium/src/data/api/events.js\":\"a6a40537854ba4c2\",\"/knowledge-medium/src/data/api/handle.js\":\"8b8aee98ddaeb28a\",\"/knowledge-medium/src/data/api/index.js\":\"745bb1e10ce090a4\",\"/knowledge-medium/src/data/api/mutator.js\":\"3c7f9780cb92789c\",\"/knowledge-medium/src/data/api/processor.js\":\"ec44625e449db2f6\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"868c7bf20138eaf0\",\"/knowledge-medium/src/data/api/query.js\":\"1bb6aa3a486f997c\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"d0c6eb448a1744e6\",\"/knowledge-medium/src/data/api/schema.js\":\"8b8aee98ddaeb28a\",\"/knowledge-medium/src/data/api/tx.js\":\"8b8aee98ddaeb28a\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"7fdc604af0a45fc1\",\"/knowledge-medium/src/data/api/user.js\":\"87d5134818813c6c\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"62daff8228e40aaf\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"40a5c26cf3a479ce\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"316a7447221a19ee\",\"/knowledge-medium/src/data/block.js\":\"6738866c232a60d5\",\"/knowledge-medium/src/data/blockCache.js\":\"68d0ffafd9320ca6\",\"/knowledge-medium/src/data/blockId.js\":\"a1c2d4e0a3f7ce82\",\"/knowledge-medium/src/data/blockLiveness.js\":\"9fa402f5205103d0\",\"/knowledge-medium/src/data/blockMerge.js\":\"0650b34c92c9121a\",\"/knowledge-medium/src/data/blockSchema.js\":\"57d5101a2ea741a9\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"143ee42f32648102\",\"/knowledge-medium/src/data/blockTypes.js\":\"1d6a99ee63c23dbc\",\"/knowledge-medium/src/data/childrenView.js\":\"c8a193eaaf859b47\",\"/knowledge-medium/src/data/clientContext.js\":\"4eaec37b3d30c0cf\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"505f388d61480cfa\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"77159c43ea32bbf6\",\"/knowledge-medium/src/data/derivedIds.js\":\"05f99c7471f9cd64\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"d9ea92f89b9a5f97\",\"/knowledge-medium/src/data/facetBridge.js\":\"e09c7f1ed2028649\",\"/knowledge-medium/src/data/facets.js\":\"b54fe0e6f44a1288\",\"/knowledge-medium/src/data/globalState.js\":\"cb7945b7dbab9fbc\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"df4c1fbb4ad494a4\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"8ac11f5548c98c50\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"6a0194d1b0e5b0e2\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"599902f0a8c99734\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"cd28d0ba71223bef\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"53287a80802caf6e\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"d560a23cc1526c5d\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"07872470a520ff24\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"d99f8df51f158b0e\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"f462a4e9aee7b561\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"544601ef0999c391\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"8b2f02482fb2dafb\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"a7fc02fef79e391e\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"0f0c30ddcdadfa68\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"1a8cde7c04bd8d0e\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"60310f68224fd747\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"cb0ab20c36d5c0c3\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"fd0b94fc2ebc42dc\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"a63825ef2243168d\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"e1cc36ac33f25830\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"aae25fe251628ab4\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"01920765b1f819e9\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"a485e1d9bd0e1418\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"bb07da4b20f53083\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"2e08cd0b04d08dd9\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"f46e7dcc5fe9919c\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"74f395993838b3aa\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"6fb841054f1c4f05\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"63c67d218d6d84b2\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"dc67ce134c4751fc\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"95742c7c65e8d65c\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"e2312a1bcc00d8d3\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"9fb8e0bef43d58db\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"d80b42ad4f215836\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"813f3bcd02f1c553\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"f8ecaab5fe12e7b7\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"ca4e01ca05c39178\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"5250891c072013a0\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"5bc0240243e69195\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"8d3d2ca5f38ccf9b\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"a66f19b5bbec08a9\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"4a5284dc580e3e19\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"b31f562f65e31152\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"eccede2203bd1c2d\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"db74fe9f727853ed\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"d0715a4f373fbd99\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"0f02587f5093630e\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"4a2e343a8b63b681\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"cc6b595c96d1ea66\",\"/knowledge-medium/src/data/invalidation.js\":\"24196d4f7b400c04\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"3340a966f188a062\",\"/knowledge-medium/src/data/kernelPage.js\":\"c6a66e85dadeea92\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"74bb2b8e8fd3fa8c\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"2d706fdadce7202e\",\"/knowledge-medium/src/data/localDbStorage.js\":\"73f83803e07b4255\",\"/knowledge-medium/src/data/localDbVfs.js\":\"78ad2123630117bf\",\"/knowledge-medium/src/data/localSchema.js\":\"8c589dadad2edf25\",\"/knowledge-medium/src/data/maintenance.js\":\"8efbbc992849cec5\",\"/knowledge-medium/src/data/mergeProperties.js\":\"fcb0e181e24de0ff\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"316b62693ad1a667\",\"/knowledge-medium/src/data/migrationsPage.js\":\"23697919524553c5\",\"/knowledge-medium/src/data/mutators.js\":\"fa4a8b07f9845515\",\"/knowledge-medium/src/data/orderKey.js\":\"e9f9127e41ad0bdb\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"e1ca3e8065ba1df4\",\"/knowledge-medium/src/data/outlineSurface.js\":\"44156ba63c5ccb7a\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"d04d35d39834aab9\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"faff6c9770a90f4d\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"f54bb03321645208\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"4ccd93f44db22569\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"372a794484165d6a\",\"/knowledge-medium/src/data/properties.js\":\"6b8cdb3189ecda70\",\"/knowledge-medium/src/data/propertiesPage.js\":\"75dc77b5ff1a2923\",\"/knowledge-medium/src/data/propertyChildren.js\":\"891a9a3d74d9e534\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"3cfa1a82f1df430b\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"c48a77c09deb3173\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"26d55925926da20f\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"527b84a08374693e\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"c81e1b193c7297c7\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"abb8e68bd04ee3aa\",\"/knowledge-medium/src/data/propertySeeds.js\":\"0af3862b21ffb004\",\"/knowledge-medium/src/data/recentsPage.js\":\"637304787db82fed\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"786ac05beb7b615e\",\"/knowledge-medium/src/data/referenceBlock.js\":\"7bb45f64e7ed9621\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"da4d4648f30eac46\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"243f5949fe2732be\",\"/knowledge-medium/src/data/repo.js\":\"79e6936301c82149\",\"/knowledge-medium/src/data/repoProvider.js\":\"28b8f547fad2a30b\",\"/knowledge-medium/src/data/rowProperty.js\":\"8a5c45541c7f1c30\",\"/knowledge-medium/src/data/searchFilter.js\":\"70b4cb451e9c179c\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"3aab3daefb88bd21\",\"/knowledge-medium/src/data/stateBlocks.js\":\"d066e7fc6f4ffb78\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"62000715bae1b2d0\",\"/knowledge-medium/src/data/structuralInsert.js\":\"d30a727ed2268b84\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"f44757bd93a84742\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"cdcb3c6e78f56fe9\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"cacb4f75bb41246c\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"8c108f25b2963eeb\",\"/knowledge-medium/src/data/targets.js\":\"086e0460c67bf611\",\"/knowledge-medium/src/data/typeColors.js\":\"c9facc64eeb9adae\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"a17759851880df67\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"5fcf9bc2e980383d\",\"/knowledge-medium/src/data/typeExtraction.js\":\"cd25517a90945781\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"4a3597476fe2726b\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"72f8c1eda3511039\",\"/knowledge-medium/src/data/typeSeeds.js\":\"17b2d86a8354931a\",\"/knowledge-medium/src/data/typeTagger.js\":\"ec4c1c6ecccf8df9\",\"/knowledge-medium/src/data/typedRecords.js\":\"464ba7c717d19c1e\",\"/knowledge-medium/src/data/typesPage.js\":\"6ace8625cd7be64f\",\"/knowledge-medium/src/data/userPrefs.js\":\"b0aa626ea95f8e87\",\"/knowledge-medium/src/data/userSchemasService.js\":\"a71a2ea71d75c19f\",\"/knowledge-medium/src/data/userTypesService.js\":\"dc08bf59356cc7cc\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"1bf12d1a2b1c98bf\",\"/knowledge-medium/src/data/visibleChildren.js\":\"217af2013084f82a\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"1b58c813ee489a65\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"343310f7819f042a\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"090c662651af673b\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"140c2bde6d2776da\",\"/knowledge-medium/src/data/workspaces.js\":\"04f0a0d10f2f0e20\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"d4de50cd9c99b469\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"d62780800bbeb462\",\"/knowledge-medium/src/editor/atTrigger.js\":\"ef8235bbd61d45e0\",\"/knowledge-medium/src/editor/autocomplete.js\":\"982a8c0698a2928a\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"0f76960579d6fa1c\",\"/knowledge-medium/src/editor/contentFlush.js\":\"61394724c66f5c81\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"bcd1ca5044323fee\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"7f261959ab9862f4\",\"/knowledge-medium/src/editor/insertImage.js\":\"4b9fad20aec1a568\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"771d1afc2280bd32\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"5e6e28f26a9ca659\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"ed496484f9891585\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"0b074f365cbd4ad2\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"4ab2bb5a6c79b7c5\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"238bbdfad0804b6d\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"6ec05992909fd02e\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"72ca873c3bf13176\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"e721c704502d2a18\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"78317a3691b123ba\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"7451e78ae7314a19\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"f2dd65957df9fadc\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"696e1d074806be47\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"7132f41a253753f2\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"212f9b5db5991971\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"b97c831a05ee417e\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"5e756dc27117f68e\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"8fcaf6d17c715c79\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"4be873f8512d6add\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"de024565b31b3e72\",\"/knowledge-medium/src/extensions/core.js\":\"dad3f1e89ab3ba5d\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"ee916708c2e8b9d2\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"ea55b0d19757fbfb\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"b8214d227c1b0df9\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"c0a28f7a22df7f8f\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"16d8820fb74ce962\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"2d2143d6c622f075\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"a4ab3db58bd5861e\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"ccd137e367060105\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"9722b7b805ed2e0e\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"b4a69f7a096ebcb0\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"74c3b9dd3b023a4d\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"ee16db4d0d98ff22\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"ddd4524ba1c2ea18\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"642e9a302938191a\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"edc5da0ec329fdda\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"4424d5b4ef20e6c5\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"8b0154ac41834b55\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"d63344eb964ff735\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"e5bf5e6569e62fdb\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"d5414b3ca9ee0ce8\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"f5cc4cf6b068e3d7\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"d364016182a63aea\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"17efc005c739f652\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"4668bb20b07ae144\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"6152db84bad58039\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"40eff36b4c737d77\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"480b1b0b0281a830\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"6c3208b064833b7e\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"fe260875665d9f0a\",\"/knowledge-medium/src/facets/facet.js\":\"4dc770d917cc5fe7\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"b233ceee559ed003\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"010184f8a55909d8\",\"/knowledge-medium/src/facets/togglable.js\":\"60c1491362efd10e\",\"/knowledge-medium/src/facets/variantFacet.js\":\"27bf693d8e55acf8\",\"/knowledge-medium/src/facets/verbFacet.js\":\"63f631b9c9d28c25\",\"/knowledge-medium/src/hooks/block.js\":\"7e377dd496dd9249\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"38ba634d56087ad6\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"7670e38e51e7f3af\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"9d3a56b8721a3e3e\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"0e29d7428da6b214\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"034b113d78c2eeae\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"42f67f00234759e5\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"d89606ceaf865f8d\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"70dd46242366556b\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"a4946e4d553b7098\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"fc25f80061adc28d\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"914e71f01e5f728f\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"2b1e6a3ce89050cb\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"67e8d74772e240ea\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"e641a1db770632cc\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"192b8a85839c4da2\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"5758703784bcd007\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"1e184f71b5d9369a\",\"/knowledge-medium/src/lib/utils.js\":\"2bbf335fba0cc28c\",\"/knowledge-medium/src/main.js\":\"76d78dfe8677ac70\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"32c9139f04b34cd4\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"357e8ab985fc70bb\",\"/knowledge-medium/src/markdown/context.js\":\"c2d5b16811c03936\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"14d434ef0ba77aed\",\"/knowledge-medium/src/markdown/extensions.js\":\"58c33b1025aebe56\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"1c904bf45b752aa7\",\"/knowledge-medium/src/minimal-editor.js\":\"994b1c53fbbb8ebc\",\"/knowledge-medium/src/paste/armedCut.js\":\"66e1c8b37478acae\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"cd74c153373922fa\",\"/knowledge-medium/src/paste/clipboard.js\":\"d3da79dee729c8e4\",\"/knowledge-medium/src/paste/decision.js\":\"7ea9543247ebecbc\",\"/knowledge-medium/src/paste/operations.js\":\"2cc452833e936b8e\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"d736cee618f31d5f\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"40ef3b6f9c175ba6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"facf84030a7b4578\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"c363dcbeb6525b7e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"f6d596273010fd1c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"93205e5f638ee0e2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"04cdbc4a182db765\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"81d86310fb3c0b0e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"d8526814d8c5ad10\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"fb01a188b6fddc0a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"cb5db4652a508998\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"47358002b82086d0\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"b66a54a2defd9a3b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"958353f00571bcfe\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"5b8f7ebe3c86ef10\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"097610a1ce771323\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"b842fc91bb827c8a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"196e3991c0492284\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"c502bad3ea552976\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"a6bfd238d670b251\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"eb35b3f3d6e845e9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"d9a9db2beb6967cb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"34e046ec62daa68e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"a21bb2b355706016\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"7085bda3e3a26ada\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"3b7d6d99a8f60a6b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"893baa62bc606ff7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"8a44c86ea1d50f97\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"05121086d1c848df\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"e435c539c4cee975\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"484b45c06193fe20\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"ebebc4a60852cddd\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"ac77f04cda5f6b32\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"47749b3c32813808\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"80449a321d4d2d13\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"2ec0ab6f7e8273c5\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"41dcb10754eb544e\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"aeb0a20997062eac\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"74ebd40527b595a1\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"7a870bb05f701c34\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"466c70357611c57e\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"dd1d3cc059508723\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"ce48176e0cb29237\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"0f64670e9678f0ef\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"32c56d43a25b1906\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"3b71dfd6471f7afa\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"d0640580ee28873d\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"9cbae0990b27171c\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"92d762db6d9940da\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"5efeb044b3483728\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"e330c60a6d1e8e40\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"375dc290db14832a\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"69c91f9d5a4aa5b2\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"abe94613a41266e1\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"07ed8b595a292e9b\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"0ef971a32483370e\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"1fb5c8c341a13718\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"466a7fcdaa584505\",\"/knowledge-medium/src/plugins/alias/index.js\":\"c082d536e6d05d73\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"2527e489894796d3\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"50d081ace76bd889\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"d52c49b90b06f45f\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"2e894d52d3af77e4\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"78886627574a62e8\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"bb38a0cff1556b4e\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"af995cbe0126af2b\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"9cf094ac77802ac3\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"10f852f0ff9428f6\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"99c6d98fddc5b39b\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"83abcf29a76101c6\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"491e6a148186e5ff\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"65f6c9f0a2893509\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"a6378dea12b2cb9a\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"86f370bece61245b\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"30401ce61e594ce4\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"e68ecb1ca5a07b97\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"bf4cb0381721b90e\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"4209e3c9e4fc677d\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"64a3819f0f29f79e\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"ce2f7298df4ff513\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"59f89907b4782187\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"c86abae6e63e17b6\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"02e77b4e63730b8c\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"965db53db5ca5542\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"926a86bf5341f5f9\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"1b15f7926189bb19\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"33d38ff47ffd7c79\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"e43ccdf00bdf8a32\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"ad39e1b0e34b6b5c\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"d10cb0c9e8ca4761\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"8f1bb3872a804bb0\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"f4a3beb533675de9\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"3f0934696e84c574\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"a6a4ed6f0e323cf4\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"1c0710fa47c14bc5\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"6f94187793a6717e\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"eba670b66542b1f3\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"4fa1d0566fbc1c14\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"5dc951fa18cbe858\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"6a1edd6d5d9b9ddb\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"22c1a032e3de4003\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"f39b30f8c9d1d76c\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"4737f8681fb17ca2\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"fc52736668704bb0\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"0bffc84e1aeebd9b\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"079f25abe0e0b11c\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"571cc09b964ec4ab\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"a6100e68c2c67c9f\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"db07feced2df45ed\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"43238363270e03f0\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"0c1ba1c7304a25ea\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"d99165ca55ddc3c3\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"06e5e2c11f478760\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"555d27c0fa3d104c\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"8173fea63bc7ffd9\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"759918e06feb3154\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"ab025f966e8e24af\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"966d78a898f06619\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"7a632cbd1c186033\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"88551dfc6694e987\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"d5b8b20cae975a2d\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"d98093362f4ec638\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"e34e887868a380fd\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"63a043df1c2e971f\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"290a927ccdcf5b91\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"cf7dfc75892c9903\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"89a5fa322d4ff2c4\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"aabfac0b8bbcdf24\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"6b5a3f55f53c7149\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"cf0f339e9ccba4b2\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"7326c3701c75c89c\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"d3117995f4d25825\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"c68c24ab7faed3bd\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"360c0ee3cfe5ca53\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"b82c1641966d0a5d\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"c7fc69412d4a039c\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"7f924828903e9453\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"3eaa2450c982825f\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"c94e9a3593cfb0c9\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"ed49f675d93a6ade\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"ae45ad4f8e18613d\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"10df79d485c81f71\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"2f751271586fb88e\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"b25f78df375e154a\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"75ffeafd1b152a7e\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"48091d5e330fc1ff\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"2894bdd1c1ed67b5\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"6afa9a626c47b347\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"66142335ad3e0d3d\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"e28d5bfcaf0b32c6\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"7248e9deb29ee980\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"d695c61a1d42d9ed\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"6ae77d865e6d84e2\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"ab873019f7a87417\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"8eede98b1f3d6659\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"9addf6b18939c4d3\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"8c98233de22ad518\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"c7fee6cfd3c233e3\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"65fc3fa392b545b5\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"5cecaf2fbd9a9872\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"2d64ec26355fdbaa\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"dbfa53ac3e76975a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"bd643acff4956cd8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"ab80b18291486a69\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"e87d671557f4c0b7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"172c7a3f615f7dc6\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"caf0a45278f9e734\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"d09f9047811d5b86\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"72b7a1b49a76eced\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"a6d83a58da7d455f\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"bbf63a7bf2d99d47\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"f39e58bb6ead7374\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"c01b5b233ac49356\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"9c3c59f748596ab9\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"2dff7083ead5213e\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"cbf5cb151a5bd2ea\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"e5426dc0cb4cb976\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"ea7113ab3c27dadd\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"c76003242dcc1198\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"1a18d17c51917484\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"c8f9b88a4f81b6ef\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"d177a7c46144dead\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"a65f698ffffaa406\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"f83306a1531688ef\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"b80284ddb3540630\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"a9f2dcdaa960f56c\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"ed7335aba7715418\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"e205a5600bef0b26\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"0a97b12defd1b901\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"ae21e5b7f407ed7b\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"7751063cffd251ca\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"d16abd785329909d\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"07c872ca5f51f7eb\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"c692d6ee4aae9dd4\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"aaca6e8d4c971285\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"41db831eb081049c\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"c4421d4af8b45472\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"60e33f7098999aa1\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"5ecfb71e9019ef85\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"87eeeb54c365091a\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5071ec48b4b68eb6\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"9c1221fd62e6f110\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"d08c052668c019e0\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"306919e13f6ce314\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a6ae5d6b43dd9be2\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"01a70e98699cd75d\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"24fe8a260f23bd9e\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"e39439c477a0cc27\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"a61dcf57dae26c88\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"b6ec470277575244\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"f4ecb898102b40ca\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"84f9aae308c69a60\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"532a2f030576e721\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"dd6c568b619fe919\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"c9f87fa9f98c5102\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"170823557c417c7e\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"208b12759aaae78f\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"741d872cd9e94948\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"de8b3fad16e68d4d\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"87e76a2f344d1b8a\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"fc228e9972dbaeaf\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"fa7ae1f6b7f2b7bf\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"fa3861ed5589817b\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"79b28f98ec1ba9dd\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"9cfe5065c74417f9\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"083ba1c109b83a35\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"b78bc3141b1a3031\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"b556df457c04e06d\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"d083cb0d61c02270\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"0b38164f7a6e90f7\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"1e003920f45c42e8\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"5e942fe37c04e4d0\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"eb1dd9268b4a635d\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"2be687c5de0cb9f0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"2642efff75f49ed9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"ee6ba579414e7a3c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"00ddfa57efa928f3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"1df6c26f096ede91\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"16d02fd2d17387d1\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"96144434d2b5ea89\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"2628d7abcec66d7d\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"b50bcb0d4d15a4b7\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"57746a03a28de217\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"9ec32830ca3794cb\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"8b1ddecc2a2a0b40\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"6c65d2380b5d6554\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"b002392333398570\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"92547f47a5d00ac1\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"618606378b9fc35d\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"d88cb9fba2a30f15\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"6f9b2d760cd9edeb\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"fcd6664cdbcd656f\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"227c726515e90f85\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"5c5c96e831df8ec4\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"c505eef7a5df0739\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"4408fcd739e1a490\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"9beab98560e7e252\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"3ad95ae6331c7576\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"58af3817b553f3ab\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"cfa00370f3e87f48\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"dc1520ebd5c3326d\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"6d99dc9226699273\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"9c1936256b7d08bf\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"dc0f0eee8483076b\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"9374d37977ea8aa7\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"5d58653e60bc866a\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"cb5b7b3180732b7c\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"75cebb728474cf42\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"bf7e19af09c544a4\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"8ee497f68f26815d\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"691e859b72c3802c\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"54b3dbb5cec792ea\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"73a36e32afcb8e8a\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"52df079514ec89c3\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"7d42f2f866a07b61\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"4551e5ef78251208\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"a0764623329c57e9\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"53b304c232beb53e\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"11f2f599f50444f2\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3af0b7624a23a9d9\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"dba12d9810aa82b3\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"a3f81923c3bd8dfe\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"414c42b76a05bc47\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"7cffacbfac7956b2\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"9023682c24bc41e3\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"194efa41e0148978\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"e84cd66c9fdbc223\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"111d82aae3cf8b49\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"821893d5c4a8eeaa\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"70d723c8fae01e67\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"96369d2d460da406\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"92edabb4f9441f44\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"95aa1a41417b7151\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"4cba7ae3dfbe03f8\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"0fa478e3f7984d65\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"8cee98d8be65240c\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"1ad1da90e6d1a22e\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"e3a1258888207675\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"ff73df07de18d509\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"279069903f1ac7a1\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"c743599f2523c947\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"194a310b689423f7\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"2248e68f787ee893\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"f222b7d5e852e30b\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"a16a935b85ba9b7a\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"e3fabf2250ce8922\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"dd34cb67b2fa86b6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"a2bdbfba4421548c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"0eb067b099b63ced\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"f37b33b2b54a22ed\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"c803b78c1ae00b95\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"f412425ee1417c3f\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"6811215bb298b822\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"f34d2b11feb10ad3\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"b617d0cb73d568e5\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"a0475338a77035eb\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"6793c48b2054970f\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8e340bf320132544\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"b952e2e1fd439442\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"dd843913fd329544\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"63b85463eb834d40\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"d50421a79638436a\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"70264cdf462d00d0\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"0ef2179d581b69a8\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"c98499c0906ecc87\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"5a53108e6b5bb01c\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"c35055b468ad14b3\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"6c7df35e3f39df58\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"2a687550472e9a70\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"0d5d9dbd3b450f82\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"7df1275a63288e0b\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"1e5bcaa620c33a0a\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"defb77b9cc98b87d\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"84b1e3fea11319fc\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"79f5f82c47ec42de\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"f8f8667a5468d9f1\",\"/knowledge-medium/src/plugins/geo/index.js\":\"55aeadb55e17e851\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"5bb5968442e91de6\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"98a28143a5884514\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"7c2358636d6d3549\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"d0d64d0d19275368\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"62477a739cfd5f2f\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"4b2399256d6cbe3c\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"f8fcaf8964df787c\",\"/knowledge-medium/src/plugins/geo/query.js\":\"340cd29ca6afd338\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"e1562115fc4fa37e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"9f0a9cb6a3c25725\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"9a9429c64a528015\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"0717315c8416e861\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"f39a27ea66b88a34\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"e2ef6ab48de399df\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"ebec2ee5793e9128\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"1f843542d5fc2b74\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"7614d4a2b9352f0d\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"6b37d18334a41a06\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"c5d6cc578e30d529\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"889c55c3cb4f3fa0\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"c1bc702ef4e62785\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"584c941688396e22\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"55271ad425be4c3b\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"43f0beaabf3655e0\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"4126e5b4a1e0850c\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"90d5adde58dcd6db\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"f63cc58003ad6e57\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"6e873c676be983f7\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"052e5313821a675a\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"d504298e69e9faac\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"8283f03fc7acbd6a\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"1175fc241d620398\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"570551696259cc21\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"5158850221669629\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"56093e48b8882a51\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"ae0137bef42ea5d0\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"b40aa087d96751b6\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"86386346b401510c\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"a619b7555e65ae22\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"3fb8c38a9574b431\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"411e345ff30f4c1b\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"00020ff7a490f10a\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"30733263b382542a\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"4417145e5ec9b461\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"8976297c2f129527\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"bfbd26d5dacefa28\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"592f54c5ec13a3c7\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"e89203fe4161dff9\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"e7d644d9ddc9ef52\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"a60556b114ca9649\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"3780304cdcef19fd\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"bff2a54d5d1b0717\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"70057a7450c0a08f\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"1065b74da9508451\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"81c2099a73640f7f\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"6bf9436eccbe2836\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"989fa00ad38233e9\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"0e9ad39dbe4f15b1\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"0df08d5124656850\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"169616d64f92bcfb\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"b93eb045676d5526\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"5323dd8d8d0183ab\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"fe4aca22133f2e42\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"7d09660805e2c7e2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"ff1758365a8ca7b3\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"5faa57e65601a5d0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"7995ca49a00d5217\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"fd5f467e1940c1ae\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"5b0fc481c314e4ce\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a975531f02bba32f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c7094a915d3d68c8\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"0ab5f1aaf5e842b5\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"1d94f7a8220cf87a\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"bf864e27fb9903a5\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"fcc4d4b2f156a8a9\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"885a3e10e2e80614\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"88545bbb10a91de5\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"a70d0eaead4e5e39\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"bb69ace691160b0f\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"cd6b588397f13758\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"e61c585e1a10cd46\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"3025c19e3d899030\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"53827666d8c35afe\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"b0bc8fce37cd11c1\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"20ee875da72a5d9c\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"7d96f54cd90cfb77\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"7c602de642481caf\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"ad4d4b98f7ac4097\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"8a387bcdbe616bb9\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"7253ff6043a06626\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"0d2a1782f5b27431\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"23227c305b1ee182\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"2ae396b1b34bc479\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"46c8134d9d0dbfeb\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"4d1ed5959e3f3d8a\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"873992d27979887c\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"73d7ee3a35a99a09\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"052c1660825ee47e\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"49b37c26a7e15554\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"fdd6625f8799e03e\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"ef392b6415ff4af2\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"9cb637b09602583f\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"d952ea1275777900\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"3ae3635470704e08\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"d3e4d5180b7ac31d\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"755c171942ff41f8\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"920cf7fdd0c1066a\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"36a6c28f620b3286\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"bf06170e2b5a681f\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"aac30929dfd510f6\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"9c9b098e06c72f8f\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"b4a18376bf9b5038\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"41fa90f9f18ebdbe\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"53fa3b09e846b391\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"7974f828bd6696bc\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"32e1117c2a4eaab3\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"cbe3b35222648665\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"d2772befbfef3a3d\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"d99495da21a7b447\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"b339d9e5f09da37e\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"3215541e1027e923\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"4110ee5910db2371\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"9f0900d90ffe452c\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"3ad2919b3714ed51\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"97e1826b0b108377\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"447047a8188872b4\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"b2ecf7a0d1fe3c48\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"7e74f082e22c65a3\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"9c6dad9d304c9f09\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"ea0760f81457fb3e\",\"/knowledge-medium/src/plugins/recents/index.js\":\"b93152840df701d4\",\"/knowledge-medium/src/plugins/recents/target.js\":\"a2777f9c6d8c6ac6\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"546901421bf23d85\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"5d0fb5b4da1f35d8\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"6cda7c2fbe2a6cb1\",\"/knowledge-medium/src/plugins/references/index.js\":\"9f16c74d4be8e378\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"f88ff8fc82f91887\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"f8ae4d9fa85dc801\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"d6a5099105bfa6b8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"07101cfa1608866c\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"96da4e29489babb0\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"51338bcf7d518651\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"8db1331f815602cd\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"fc2523ba33d3a3f4\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b42bff8c133b6b29\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"7d7204d689f84117\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"4d6b1f3331012b7e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"290e2cca12d1b09a\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"1b1051771f2799c0\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"756e4072e77dd98a\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"a67be067af2e1074\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"3d9bf8fc58f374d3\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"204420bc6ee2e814\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"0def5e45ae4f74c4\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"8a3f54d94112e44a\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"97524ec07653a879\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"b8a311c37c146733\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"5491e2598f0e0e90\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"f39449ccb4991674\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"862aae77111d53a0\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"abfc92dc7e354167\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"314d18ff3e341fb8\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"9d8c99a01eeadf81\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"faca059822da9f64\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"b830990e32405095\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"b697e2a7afaae8df\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"cdf1a4466557ec51\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"8d39d6921e753c2b\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"5cfa9cb76ebe84fb\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"e494406a8c2c7711\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"a87725756263c3d7\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"57e8032d5a0c9a41\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"d19dafcbb412608e\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"97cf529b80d90f41\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"c112760957ebe666\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"f1a52665a9ca2165\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"414aea55e7e22ab2\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"024f174c93f4e16f\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"283efdd15c314615\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"8a41b746f548902b\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"ede57ced5eb15cff\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"1e9edd23058abbf6\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"5e1da8651c530271\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"0c0a5bf0fef4e2b1\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"02b78ac03a774657\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"841c4726c7630700\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"9bc926f253dcd901\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"7d874bb170f26572\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"b26f43e8e5fec16e\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"bf311a48e0f17ce0\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"2fd7b21e2d7fcaad\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"98be7818350dae0d\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"fd07df6b78f8e027\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"552c50076dc904c8\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"7918183a9d1e7062\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"4f73d045e41cc413\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"4bfc5ed30f257795\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"3d0984e0d46b43d8\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"a117877167248257\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"56066735772ee7db\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"41ad49ade27301d5\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"e6fe569c1ed1f7f6\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"f32b0160d5309043\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"a1eb4c096f47cd27\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"dc0ce1365502f0ca\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"28f84716af8e6eea\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"5d8332bc5072253d\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"0b046b87ffff279f\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"69e43ca78fc6023f\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"b88ff4dd413a21fa\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"d72578abd04bd7dd\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"971becfe19099150\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"d023841c6d077dfd\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"381aa8fbd3b73c42\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"c4f355cb2bc27e70\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"c433219603635432\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"2f4f32ac8ed2d1fd\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"72377de53e7cf9f2\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"1dba76c8c2f1b72c\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"fe18267fe9c196de\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"5080b91a25ebef65\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"fbb4bb58d9e5e775\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"4e4ebb2201408114\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"0ec4214ffb8e650c\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"b3756b17aa873e79\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"216396870225b686\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"452297cd967d8633\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"01f333047106557c\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"2c886ade34ea18e2\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"9daad6afc7a181ab\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"fee12a8c12b49762\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"b4146a1f8706279d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"ea045ed5e72d963f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"74ce45750973504a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"b2445f00b8cb1eec\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"565d488be53005ad\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"0df780d0994cf3b8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"f9b9323718ee5602\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"35a6a16b8ddb385e\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"ba73d32d142943b0\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"70df5bda5acefee1\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"a8316824d6317cc2\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"f3a7a1a9fdfc59ed\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"29265f78549d6067\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"b311afa57617e9bc\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"1f910bfd0fc98091\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"2151ee535cad4b4a\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"bdce6c1cd904dc02\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"da1fad376113f9d1\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"4b4558982b72d382\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"4ec352c4e4544dee\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"96a2f4ff6d74099d\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"3c54ab46d175e341\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"35b8c5e913293560\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"5e4191cd15cc3155\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"fa8e7d4a8430ce9e\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"df59ff6815760507\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"cc5be7052b597ae7\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"ad7b171d46aa20ca\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"f1b73702b8807d41\",\"/knowledge-medium/src/plugins/tables/index.js\":\"6ca299f0e79d761e\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"600dc2c4135368a4\",\"/knowledge-medium/src/plugins/tables/model.js\":\"970923006e1a0f99\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"d5b5fffae7a3b225\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"d408ba2ac3006cef\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"d652de1f0bfd2b14\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"8c40167513962309\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"b346562335bc9ef7\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"132d15362596d828\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"dada03e866cc401c\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"38e0e66823e4a6f6\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"a69629ad058807c0\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"3278d171812895b4\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"aa5f86438fb24f3c\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"07b4799a34644548\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"b85f18aba425cc8c\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"9a7cfda716146a7f\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"bbdb6a0f311f7b33\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"dcef27cb79d36ca8\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"14fed957ad8bba4c\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"9c18857862b2c898\",\"/knowledge-medium/src/plugins/todo/index.js\":\"e5bd55c30515ac6b\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"1847ac0e4c784577\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"272fedbcf31c965e\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"874d675e5b88958c\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"152a5f8bb6a6778e\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"27bd79099b878029\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"681a3ad381c1702c\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"dd134d9a4a41c080\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"f1a6c94b6040a8d3\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"c82c203800b109d3\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"dbb008efce71eaa3\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"a565420d0ff92bf5\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"fccda895166ec066\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"a9a823256e93f0d9\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"9877dac91338ddb3\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"8d94ce36d8af99c0\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"eb2c7cfcd55aacac\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"f373abe2ec76a82d\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"13f63bc9682dc227\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"2f9a48726fa7722c\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"1ccb459afe0d533f\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"05e22f1612bf4c70\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"e1d7bc9bbea4acbc\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"e1f3e5fdda8314cd\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"047f5b32f50c6146\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"a7d9a5dc0e26cf53\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"83e75cf2615583c3\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"74c7e54cdbeb0934\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"04d617f3c8e541f7\",\"/knowledge-medium/src/registerServiceWorker.js\":\"8c21f717afdba1fb\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"e0e274c5fa61617c\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"edd2bd298282fa8a\",\"/knowledge-medium/src/services/authStorage.js\":\"4d1b233f5ac04beb\",\"/knowledge-medium/src/services/powersync.js\":\"a42a59c262a706c7\",\"/knowledge-medium/src/services/supabase.js\":\"304d37293356a811\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"b34709b7bdd97984\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"ab5fccfe243fad6c\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"a0fe3ec9c547a180\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"9e6b42b6e45a5965\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"02f173ba713c4995\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"a1cec7f206e63270\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"094656b867b33a74\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"56fe26b8add7a4e5\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"45f1421cbc3f47b5\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"afe4e525b24b5569\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"aa5a503a1dedaf4f\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"7b7b0f01a7bc4459\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"7804110513d21e9b\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"2f17f918947afa18\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"3b7cbb70a0ac18a6\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"4301943422a760c4\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"b85ced17720901fe\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"ae0a7098f15fa09c\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"656959b3bfd7ada0\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"6e4405e038721bb9\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"2607ac9c17055b6c\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"6635ddae7ad29d15\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"abcc9c54a0f014d1\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"06dad1ee90ed5b4d\",\"/knowledge-medium/src/shortcuts/types.js\":\"4c6c77f788d5dd3c\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"117f7923e4d13f4a\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"cdba817fd303d9bf\",\"/knowledge-medium/src/shortcuts/utils.js\":\"598fa18e61813595\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"221c6d64f46cccce\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"4fa0143508981966\",\"/knowledge-medium/src/sync/byteTransform.js\":\"07bfb04fa120d7d3\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"42024506d8362bf0\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"8bbb13ed43a737a5\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"7666c2cc9f9cf6a3\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"3a7946111b3bbe17\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"78664798018b7bb9\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"d10bac8f9f9577d2\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"4cac07bf9c1305f0\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"13a4ac301d733bc8\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"8a1e6daa9c79bc48\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"29add766fbfd88da\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"39b5da881486a3ca\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"13f2ed72734ccf76\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"bc826cb50c801463\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"84f0c1fc2d47a21e\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"d38d46d294d2271a\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"69a67bae4ef9a008\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"99e7913cc6d1b771\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"6778af0265eb8e26\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"bb7173e41ecf2cb2\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"eb1d68226fd47d14\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"4e046f08b4786816\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"4fd657a6bcd96f5e\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"7c83443af99f5da0\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"0322795b4cf0cfa1\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"5656cbad8ed3b9ee\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"18c9aeeb82f5752c\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"aa2a72894b58ce12\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"17b28b5d2b7ded66\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"aec4602152e06e74\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"131da68ac4d84eef\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"956e30b6a2dca957\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"773f5aab49796d6e\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"da2e80fe5a35a04f\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"11d7d817764512eb\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"a246c7bb49228988\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"932d9a7cb43e57bd\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"6c8d2c30fd0349c7\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"7d2c2f502d602a02\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"5dc3bfb5f6c02463\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"929ef9c0ad98eaca\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"167d0c6898315a06\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"e95a401e9a5ec118\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"7947c844826d8631\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"2b985cd244aa5d82\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"ee3d179593d32a88\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"3f0f66835dd967a3\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"6cba3214c07b351d\",\"/knowledge-medium/src/sync/transform.js\":\"b38d6ec123042ea1\",\"/knowledge-medium/src/themeBootDefaults.js\":\"e109b29268323fe7\",\"/knowledge-medium/src/types.js\":\"b4eb52a17c72e2c6\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"b50d4ecb643804a7\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"659a5e26494fa493\",\"/knowledge-medium/src/utils/array.js\":\"b8efa2d5e3fc058c\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"5aa66083f2e561db\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"52821f99b5151187\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"383da7b287e479af\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"c39b0bb176120356\",\"/knowledge-medium/src/utils/callbackSet.js\":\"7f15067dfbe6b49d\",\"/knowledge-medium/src/utils/clientId.js\":\"a69d82dad74a40d7\",\"/knowledge-medium/src/utils/codemirror.js\":\"928cdabee813dc79\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"756154f8f872ac8b\",\"/knowledge-medium/src/utils/copy.js\":\"bd84023a6fc37b19\",\"/knowledge-medium/src/utils/dailyPage.js\":\"a7143ecdc52d97d3\",\"/knowledge-medium/src/utils/dbForensics.js\":\"23a82bd96c7e175b\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"344953e80fa19c5e\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"ddd1ab7c8c0f61d5\",\"/knowledge-medium/src/utils/dialogs.js\":\"d5764f8d26577d70\",\"/knowledge-medium/src/utils/dom.js\":\"dd994b90aa1da634\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"08728b6aaa023174\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"00c5346c49ba2438\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"f76068dcdd999404\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"e14b4f02162d91e4\",\"/knowledge-medium/src/utils/flipSlide.js\":\"603f7b7de6549c3a\",\"/knowledge-medium/src/utils/fnv1a.js\":\"2ef76b6ff3ee78c6\",\"/knowledge-medium/src/utils/formatBytes.js\":\"a213cac1cfe411dc\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"f58eaf1356289f8a\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"826bad65b8ff2856\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"2d9a6b9f02f217ae\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"a1d107fc74b7e7e5\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"7a3d8fcd4ae9a185\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"122ea968c42a87ea\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"f24ae00184ed9859\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"c32844e8af6addc1\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"a1825269198e5072\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"abf806f043c46f86\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"2b2d70e6908f1317\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"f4688394a800d169\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"06f7ae4d37fcc385\",\"/knowledge-medium/src/utils/markdownParser.js\":\"edcd238821c734cf\",\"/knowledge-medium/src/utils/memoize.js\":\"8c3b1438ab575d75\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"43903483bf36ad00\",\"/knowledge-medium/src/utils/nameList.js\":\"4d64d40aed1321e3\",\"/knowledge-medium/src/utils/navigation.js\":\"fd0f02ebfcc456a3\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"ec90d371eb904a98\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"56bcffeed2603da3\",\"/knowledge-medium/src/utils/panelClearance.js\":\"711c6a0f351a75ed\",\"/knowledge-medium/src/utils/panelHistory.js\":\"ad82cfdaebce414e\",\"/knowledge-medium/src/utils/panelLanes.js\":\"9a4d22187e4cad77\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"9b4862a24b261936\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"55d24671e958e49e\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"0feeef4d3e0f60c9\",\"/knowledge-medium/src/utils/platform.js\":\"5a4b62ff32142100\",\"/knowledge-medium/src/utils/pluralize.js\":\"975c61f37e9a386c\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"30a3f68045fd778e\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"afede6a8ef486079\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"7b0445eea1278ba2\",\"/knowledge-medium/src/utils/react.js\":\"cb56ea37e3d9e59a\",\"/knowledge-medium/src/utils/relativeDate.js\":\"6487ddb6376c2c6e\",\"/knowledge-medium/src/utils/relativeTime.js\":\"dc5c454e775f5f6b\",\"/knowledge-medium/src/utils/renderScope.js\":\"394e51e11d9f6a8f\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"6e98c5bc942d74a7\",\"/knowledge-medium/src/utils/routing.js\":\"7385ddb857ff5afc\",\"/knowledge-medium/src/utils/safeMode.js\":\"07f1b088619ebca3\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"0b8791d5c1fa813a\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"d41752a96f1a8bdc\",\"/knowledge-medium/src/utils/selection.js\":\"75d5228f3d9de006\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"421fc615ced5eb36\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"0f908d9ec08c6c0b\",\"/knowledge-medium/src/utils/state.js\":\"f1e82b0220c978f1\",\"/knowledge-medium/src/utils/string.js\":\"08a24dba709453e4\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"1a602ffc971e7ad2\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"e26ad38f616ae7f0\",\"/knowledge-medium/src/utils/toast.js\":\"4c48f99ad6ca5e31\",\"/knowledge-medium/src/utils/toggleStore.js\":\"6ad5317e64edffa9\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"1884f8a25090c4e6\",\"/knowledge-medium/src/utils/userActivity.js\":\"4b67d5d7402e9937\",\"/knowledge-medium/src/utils/viewTransition.js\":\"ffaefc457047faa2\",\"/knowledge-medium/src/utils/viewport.js\":\"3f0a25531dcca36b\",\"/knowledge-medium/src/utils/webLock.js\":\"e10f1d23801bb2ed\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"79e171eee2f94026\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"c9709ea7dfcad896\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"3519e5c6b96bd4cc\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"66a3393a94cae4c3\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"9395fa2bf3e5a78b\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"77e30e2e8c9e4250\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"6190585df8c4f4e1\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"fc5778b2d2616945\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"e8a44afc3ec973f5\",\"/knowledge-medium/src/vendor/react-dom.js\":\"f71112dc9392e9e9\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"d16098b222d6e22e\",\"/knowledge-medium/src/vendor/react.js\":\"a97d0e092f099415\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

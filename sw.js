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
		buildId: "3325a00cf456-7bc7a149",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"4dcbe96c9977ff52\",\"/knowledge-medium/index.html\":\"4dcbe96c9977ff52\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DYl0jA3y.js\":\"36bad9714ff41ae4\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"4443a9178a05650b\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-C7svY_ZO.js\":\"da3599ff8f14d2ac\",\"/knowledge-medium/chunks/FacadeVFS-C6A225F2.js\":\"748c71af6388ea88\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BjiL8MHz.js\":\"8b1636218e80b456\",\"/knowledge-medium/chunks/MemoryVFS-CP9raVvH.js\":\"1568c35900f5647b\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DCpBQwyt.js\":\"add4dc2d66d7dd98\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-2PxwEWCU.js\":\"834ea22b78bece6b\",\"/knowledge-medium/chunks/Preview-_z4jvGg9.js\":\"2180a2f613aac4cb\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BIoymgjn.js\":\"9e15eecf6d2add56\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-vW9YBnKk.js\":\"1c3d079702179770\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-BYwT9u4K.js\":\"b48842351adcefad\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-CpD17YiN.js\":\"aebea0f83d02e62d\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-9thhjtJO.js\":\"e1a35097c49af539\",\"/knowledge-medium/chunks/react-B-q0mzxE.js\":\"cb8b5958a8c4523c\",\"/knowledge-medium/chunks/react-BFRetmXY.js\":\"6b9de845af7dea7e\",\"/knowledge-medium/chunks/react-BOH3jVGx.js\":\"492f39fd49891714\",\"/knowledge-medium/chunks/react-BezP5Djf.js\":\"22e957b50fbc88b3\",\"/knowledge-medium/chunks/react-DC39UTCz.js\":\"a810502ba3c30d70\",\"/knowledge-medium/chunks/react-GlThpuWj.js\":\"10c159bf7a0d5a88\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BYTl_sUA.js\":\"59b196666aa79db9\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Biu1QVu1.js\":\"c4f8c556857c86d8\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DKJT2ZBv.js\":\"96a4306e3afe1ce9\",\"/knowledge-medium/chunks/react-qPQ2WGQk.js\":\"38ad0c489e617a15\",\"/knowledge-medium/chunks/server.browser-q9QtgpTJ.js\":\"07d5b12665336087\",\"/knowledge-medium/chunks/textarea-DSSdCmlt.js\":\"30f1a06ba14eeb37\",\"/knowledge-medium/chunks/ui-CLjWBBOH.js\":\"66924ef07ff4377a\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"b64504ea98dff3b6\",\"/knowledge-medium/src/appUpdate.js\":\"19f74854b3d3aff4\",\"/knowledge-medium/src/appVersion.js\":\"8dc91e871e8f2826\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"64f80cdf6b532568\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"e7799853d20ab565\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"89a391210d95dd6e\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"9b95bc51b043c7f6\",\"/knowledge-medium/src/components/BlockComponent.js\":\"03d29332d117a9bf\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"ff728d8b2757110e\",\"/knowledge-medium/src/components/BlockEditor.js\":\"8e7714093be5a98a\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"d7b84a6cb0df39bd\",\"/knowledge-medium/src/components/BlockProperties.js\":\"54cc5be0bc0f86df\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"7539820231f91ef2\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"34ef43d6e4a007ce\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"0422262048f4f76e\",\"/knowledge-medium/src/components/DividerHandle.js\":\"a413e12a1951d17a\",\"/knowledge-medium/src/components/DraftEditor.js\":\"a9298877ae9ca48c\",\"/knowledge-medium/src/components/GutterPill.js\":\"1271b4d41735cc76\",\"/knowledge-medium/src/components/Header.js\":\"ef2607582a99a607\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"526847cef57608eb\",\"/knowledge-medium/src/components/Login.js\":\"941dbd10379cd68e\",\"/knowledge-medium/src/components/SourceReview.js\":\"476e8177d50511bc\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"048e90e76eac9159\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"9cdc5f9f599a1392\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"44a693862aa4e0ae\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"92c74ad69799fffe\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"107caea639ed09c9\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"61453586436ee41e\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"d4b756bcd8d2a1d8\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"c5c12a78beba7599\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"8ea87a2af5ee1ae7\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"da5eb42a49f7978a\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"bc9326d4119241d8\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"c0dfdf77138bcbd8\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"a6e7fd9fb230e35b\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"b8294e826b3ee161\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"ad010c0ef936ab14\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"863ea0d5c4217797\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"f082fe473c5568d0\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"a47c8dd12648c04c\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"06d698d73160d757\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"01a9b3ce2066c624\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"ad74d7363e597622\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"e283ffe1fe3d9d22\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"06d6cf2c78c521b4\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"7c43fd042c8e8712\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"1a839b88810d46a0\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"23b72c904a8896d8\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"888eab38417cff60\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"8828ec06c65dc159\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"2ba4ec9a21f1ffc8\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"1c63509809fc1e13\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"9c5bd785641e3dc8\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"4598e783bc2d8868\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"266d5a2ab169ab0b\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"e32823a433103746\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"bf681d0f07f5a4b3\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"2cabd3e6ed67b62a\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"c0b1ec5f20ea10ea\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"ffc5352d1555bd18\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"248992ecfb254468\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"5aa7dccc06a58f4e\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"0e96d7db943b1b90\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"36ec0c6eb2849199\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"d1883d36d085c41a\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"601b87fbd0ae8f49\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"379cdc2e4ba3913f\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"64b23840ac1923e5\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"9b8ac69ca0e9920d\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"7dd9df11cfb3e92b\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"b895e72a9b808c68\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"eb9e7a7baa011e18\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4ebb97cb9886df59\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"953686c5b5c08181\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"de5da4c08e995e08\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"f78f7bbca77f1cca\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"6ee4efb0c5b86eaf\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"bb5ca4fb6a144d7f\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"670b9d268c354065\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"f2b7b9204dfb70e2\",\"/knowledge-medium/src/components/ui/button.js\":\"6635c398a897b59e\",\"/knowledge-medium/src/components/ui/card.js\":\"7259542bd7a2dd48\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"f814fd65ace41d2c\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"7b9c9cae33735338\",\"/knowledge-medium/src/components/ui/command.js\":\"fa62f100e0fff76d\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"e6f338f674746901\",\"/knowledge-medium/src/components/ui/dialog.js\":\"70a7f59e7df2475a\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"ddca0834175d5673\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"136c8ed1e3d2b4d7\",\"/knowledge-medium/src/components/ui/index.js\":\"9ede89478002df46\",\"/knowledge-medium/src/components/ui/input.js\":\"6dab747632125740\",\"/knowledge-medium/src/components/ui/kbd.js\":\"a7bd3246a5ab9ecd\",\"/knowledge-medium/src/components/ui/label.js\":\"287b323c0fd9cd10\",\"/knowledge-medium/src/components/ui/textarea.js\":\"20920738492a4e44\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"1e5ad3c2bab1cb10\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"76489a88eaacaa61\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"66aa8711aed40bb0\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"bf6f1b9780e84bcb\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"b05051900d5ce191\",\"/knowledge-medium/src/components/util/error.js\":\"32b3ab97f5de87f6\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"df3c125f48831096\",\"/knowledge-medium/src/components/util/suspense.js\":\"96b53ae30501304e\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"a32a4ec47823d3a3\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"79db5a7a05c91322\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"e2eff01e44fab73c\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"b9f00cb6788ff27c\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"ce3b907593cf1813\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"20d392ad485386e0\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"1c9b18c5044e1c92\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"06bc566b743b5717\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"90297090cc1d3d52\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"8fed57241e2165c5\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"1b29a09fd9508e6a\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"b8373b21e645ccf3\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"3175ecd8626531b5\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"bf15c082aadcb4fe\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"33f62c8c05026ed2\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"75829bbd8a63bcea\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"5dd997a844885b36\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"e1a38ffe8ae08bcc\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"1052fa8f61d0630a\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"ba2e7460c8e80103\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"57da0cb7915b8a01\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"2738b23bd1c5a0b2\",\"/knowledge-medium/src/context/block.js\":\"57cf46b3f0e1525e\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"011525bb807bb563\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"f2ab44388784e0b6\",\"/knowledge-medium/src/context/repo.js\":\"3d9b68451ef0f419\",\"/knowledge-medium/src/data/aliasClaim.js\":\"8d2ea9391a65ece2\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"bddee52b5035bbc9\",\"/knowledge-medium/src/data/api/blockData.js\":\"27708153ac8f24fb\",\"/knowledge-medium/src/data/api/blockType.js\":\"8767b2239596b6eb\",\"/knowledge-medium/src/data/api/changeScope.js\":\"9c987ce9b7557c12\",\"/knowledge-medium/src/data/api/codecs.js\":\"10462e0441f5c5be\",\"/knowledge-medium/src/data/api/derivedData.js\":\"64c83453b67360ae\",\"/knowledge-medium/src/data/api/errors.js\":\"65cf96cb006a8000\",\"/knowledge-medium/src/data/api/events.js\":\"642c2db55f9d4920\",\"/knowledge-medium/src/data/api/handle.js\":\"713e401d9e5ca105\",\"/knowledge-medium/src/data/api/index.js\":\"68bb4afa1ada6fa0\",\"/knowledge-medium/src/data/api/mutator.js\":\"ab0bd7b22ad3b61a\",\"/knowledge-medium/src/data/api/processor.js\":\"78da3455a57ee9bd\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"cea31e763b20ff43\",\"/knowledge-medium/src/data/api/query.js\":\"d481ba13fc46a23a\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"bcbe50a56b448c88\",\"/knowledge-medium/src/data/api/schema.js\":\"713e401d9e5ca105\",\"/knowledge-medium/src/data/api/tx.js\":\"713e401d9e5ca105\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"330c155e1b842b41\",\"/knowledge-medium/src/data/api/user.js\":\"4072f79dbd7a4984\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"b734b2d91295fbe1\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"b89f47a8459923ca\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"d0f6353c47cd9f09\",\"/knowledge-medium/src/data/block.js\":\"140a08388840a30f\",\"/knowledge-medium/src/data/blockCache.js\":\"e4bd6374eb1630d3\",\"/knowledge-medium/src/data/blockId.js\":\"dc9015ddefda3542\",\"/knowledge-medium/src/data/blockLiveness.js\":\"dad129f47a7fa407\",\"/knowledge-medium/src/data/blockMerge.js\":\"87a2de7ff8c031b6\",\"/knowledge-medium/src/data/blockSchema.js\":\"0dbeb1207ceac6f8\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"31e521cc153f7ff9\",\"/knowledge-medium/src/data/blockTypes.js\":\"765c0f46f105d4b6\",\"/knowledge-medium/src/data/childrenView.js\":\"f808a3ac5d2c20e9\",\"/knowledge-medium/src/data/clientContext.js\":\"11d1b19567ed9a20\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"13672728eff83c6a\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"0201f3954be4334c\",\"/knowledge-medium/src/data/derivedIds.js\":\"ec6cf0a823ddf6e1\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"6b649a6581785593\",\"/knowledge-medium/src/data/facetBridge.js\":\"a63d1e9b4a7af5c7\",\"/knowledge-medium/src/data/facets.js\":\"5dc8745f3a16d1cc\",\"/knowledge-medium/src/data/globalState.js\":\"75fd839e40f90d8c\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"fc379de6ccd66b99\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"5d03dca7bc945f21\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"b7a7bf3a008f3a3d\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"2258079bf5de40c2\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"41be15eb9735ae4b\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"3d938aa47b11155b\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"ff205ef440823f41\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"a6cd4df8ab6776bd\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"d28b9936c50488cb\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"d920094365697b12\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"2b5760b55b6ab98c\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"5cd0c19cbd4deedf\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"86b1a229c63c2d23\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"345ed4d58bbe6a93\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"871c922a24dcf6c0\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"af3bd0ca7d396f64\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"a65fbdf29af55f0b\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"26158bce2cc99c43\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"d26288e65b7ccc63\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"6b879fad1d24bcee\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"b40605731566d68c\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"cd6b01826b3aad10\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"30a4a25d5db7c359\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"d0144c6293cd2933\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"2a8fce18191c4af8\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"4e6cf583dc327d67\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"3c91b68ec467e7c1\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"cb0348f3c0599fec\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"d10874057c562836\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"13cbbb186f960832\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"86fe39fb1a8f8995\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"23a4695076b2c7f5\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"72fa9f5aa3cf8e9f\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"66baa8da19fa8df4\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"de0e3cb35bd84fcd\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"2a4fb4eee1d5da23\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"a1f08d47d4643919\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"2d7b7e41e6a0ab5e\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"d0de1c6bb9ee0282\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"bdc79f55e579fc9a\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"8aabc8a728de2381\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"6af4dcbaf8ca987b\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"e83b014b2e3c1310\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"117101d3fd740a3f\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"26d373c2c8963023\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"446b20f5a42c019e\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"a11ed84d4e86c0e1\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"9f94f0eba8db8c7c\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"d19d957816645469\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"34cebabbaf1892d2\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"c6962e34f23fa7ea\",\"/knowledge-medium/src/data/invalidation.js\":\"3f24c8ebaa8f390f\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"43ef0120fdc9b33a\",\"/knowledge-medium/src/data/kernelPage.js\":\"672b1c4d8ba1a1fc\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"6c10be4b74313aef\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"6aa996ed8aeaf88a\",\"/knowledge-medium/src/data/localDbStorage.js\":\"2bb1b162f6885bb6\",\"/knowledge-medium/src/data/localDbVfs.js\":\"85d69d9583688faf\",\"/knowledge-medium/src/data/localSchema.js\":\"78ac22013d00b1d6\",\"/knowledge-medium/src/data/maintenance.js\":\"1b20fb12c3fd15b2\",\"/knowledge-medium/src/data/mergeProperties.js\":\"8e8b2be93d315cef\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"717e9d408b0b2bc6\",\"/knowledge-medium/src/data/migrationsPage.js\":\"7974a7ede335e825\",\"/knowledge-medium/src/data/mutators.js\":\"ebceb96a209b3120\",\"/knowledge-medium/src/data/orderKey.js\":\"dbcabc3b9243baba\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"cc96f84222f055c7\",\"/knowledge-medium/src/data/outlineSurface.js\":\"981df596f9372bac\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"9d424825c3d46c3b\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"5e41999ae4cf881f\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"8b2b209eee9dc461\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"ad45c0d67e91a5f0\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"9bdf4f7a89637bea\",\"/knowledge-medium/src/data/properties.js\":\"6aa0a9c3efcb4b4f\",\"/knowledge-medium/src/data/propertiesPage.js\":\"e43294dfcc99325c\",\"/knowledge-medium/src/data/propertyChildren.js\":\"da204b5d31da110b\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"c85b88020332b76c\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"ad9eeea0e3c2e744\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"461cca281c5e44ec\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"eb46cd9ff92a3a51\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"88345c80fa7cf3d3\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"43b17cfb685449be\",\"/knowledge-medium/src/data/propertySeeds.js\":\"ecc2372a8ea6797d\",\"/knowledge-medium/src/data/recentsPage.js\":\"d1ca8fc4cb019a0d\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c0ae8c55ecdddeba\",\"/knowledge-medium/src/data/referenceBlock.js\":\"da3093a5406211e1\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"30963f489044bb38\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"8e10563a3a25a156\",\"/knowledge-medium/src/data/repo.js\":\"e535de2a657648d5\",\"/knowledge-medium/src/data/repoProvider.js\":\"4772365f8c8f03fa\",\"/knowledge-medium/src/data/rowProperty.js\":\"e34113db6dfed06e\",\"/knowledge-medium/src/data/searchFilter.js\":\"4e7aa3ce295388ec\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"aebcd4c9357243f8\",\"/knowledge-medium/src/data/stateBlocks.js\":\"7ca37141c95a578b\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"f8a2edbbeb46149d\",\"/knowledge-medium/src/data/structuralInsert.js\":\"e36d0614046b9ee1\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"236bb3a277cff196\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"763fce066d1e7768\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"56f887601e81eb00\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"73df3dd212de1823\",\"/knowledge-medium/src/data/targets.js\":\"0f22ac4fce2bf8db\",\"/knowledge-medium/src/data/typeColors.js\":\"80e60984f4fa7fed\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"a8a4422441506daf\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"0483a60a101eb33e\",\"/knowledge-medium/src/data/typeExtraction.js\":\"ed2d90642e5825c4\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"55cdcdd0b68df280\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"7a6c060f45d96c9c\",\"/knowledge-medium/src/data/typeSeeds.js\":\"2e8681a884552c86\",\"/knowledge-medium/src/data/typeTagger.js\":\"83ac2614af944ed0\",\"/knowledge-medium/src/data/typedRecords.js\":\"0604d6da35005003\",\"/knowledge-medium/src/data/typesPage.js\":\"fae347a775d22d51\",\"/knowledge-medium/src/data/userPrefs.js\":\"fbd27fe99c4dd873\",\"/knowledge-medium/src/data/userSchemasService.js\":\"af0c1e57f55ab45a\",\"/knowledge-medium/src/data/userTypesService.js\":\"f7aa96e9d6c56a5c\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"1cc1fda0d3b137af\",\"/knowledge-medium/src/data/visibleChildren.js\":\"8e114ff57808e4f3\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"4d3f28b11464475a\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"7eaa333004ade39b\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"8ce06ace47470eeb\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"375422d2d1258a84\",\"/knowledge-medium/src/data/workspaces.js\":\"57ec934417c0dde2\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"f818114857a5bb4a\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"84343d4281ce8abc\",\"/knowledge-medium/src/editor/atTrigger.js\":\"170c2df856f2497e\",\"/knowledge-medium/src/editor/autocomplete.js\":\"8a3a6e0596541719\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"6086936399ce1f1e\",\"/knowledge-medium/src/editor/contentFlush.js\":\"4d1b72792855f81c\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"bb7c61ca2b8521e7\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"984062beac4857c6\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"3724ea73752a4862\",\"/knowledge-medium/src/editor/insertImage.js\":\"e07322ef28a95aa9\",\"/knowledge-medium/src/editor/openReference.js\":\"4dcc2417d02b5b8c\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"eb5ff6bc13679c4e\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"868d69a803ec4ff6\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"423f304b866d93a9\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"73e41be3d8906533\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"3d643dbc393d88fb\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"4f935adba1787130\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"84594d8e05e9cd7a\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"4bc67fb3b307a52f\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"a2a1ec6c129f1b53\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"7c53e9802878f780\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"adf1c30f587edd02\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"efd904ff4c6218db\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"917780b905a722ed\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"0d2bd2083d8ce507\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"d5c3656701a7ea8e\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"a3080911aee3b35b\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"f8536ce418bd28e5\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"55c162fc13e25f61\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"fe475ced07cdae72\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"6eddebce923e0566\",\"/knowledge-medium/src/extensions/core.js\":\"8b21b04205bc1d41\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"523a0cf362518782\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"8af373897cebe2b0\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"f55816ff847bba0e\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"4522ec37a0ca327e\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"07d64466424b083b\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"9bb8718e2c57b4c1\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"d3088f86cfb425a3\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"404814fa29af6f2d\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"0ad03b42dd1d0878\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"bf733f397f3d1132\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"2548ed78a565ffa6\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"e2ae11f5e9bdc689\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"9ea636fac46e0cd7\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"346f6782fb1594c7\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"7ba9e6e3c4621446\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"d8d97a2e28a7e833\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"d061dccd74c839de\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"3e27468205839f77\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"15d458054c1b355e\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"b4bd9c9c3e9c9373\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"328fad29227ecca6\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"5b2e619824216f2f\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"8b596f3c8e4c93e6\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"eb78f6fd389a7a9d\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"ea5c4c76b29463f0\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"ea494ed4afb1af4b\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"e1c35799ddc9d16a\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"3081ce3d403bf2eb\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"cb3ab6f25e30f45e\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"7b154476d88ea5a0\",\"/knowledge-medium/src/facets/facet.js\":\"a032ff8c06f4f90f\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"a6113518c21f8b0e\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"b5e99ce00d188372\",\"/knowledge-medium/src/facets/togglable.js\":\"e4413b2ac281c8f6\",\"/knowledge-medium/src/facets/variantFacet.js\":\"0a6a3b0259a6a5bb\",\"/knowledge-medium/src/facets/verbFacet.js\":\"5d01862de9f48a16\",\"/knowledge-medium/src/hooks/block.js\":\"3e9cb8b68e9e1d6e\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"05f68fdfbca29ae1\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"10c5a7a12a643083\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"6c4425dcc40268ce\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"41e07fc3b35fe1a6\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"048a824193622c54\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"0f8357635f9c4cc8\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"db051708be971031\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"88026c90d9e24352\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"3e55844cfcb734ef\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"81768ed79df0f1e8\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"840c934e02ac855b\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"14a0275b0d418535\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"bf54bb206e8b61ee\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"1a6060620ad6aa97\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"323db9f4c70423a7\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"07ea2ad716f153d1\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"919285a2021a1d29\",\"/knowledge-medium/src/lib/utils.js\":\"82dd30cbd5bdda4d\",\"/knowledge-medium/src/main.js\":\"f1e97e5a90e47f58\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"ad2263e145af9fa8\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"c861f6a5305d03f1\",\"/knowledge-medium/src/markdown/context.js\":\"802213cc92320cdc\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"5133102e73d60de2\",\"/knowledge-medium/src/markdown/extensions.js\":\"1f786c4ed45d809d\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"623640a029d3a054\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"d1abeb1893704cba\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"bebd5a75944b5a1b\",\"/knowledge-medium/src/minimal-editor.js\":\"8345d5f0d1ce626e\",\"/knowledge-medium/src/paste/armedCut.js\":\"0f2f2439d1bca1bb\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"b754434ddf64c04b\",\"/knowledge-medium/src/paste/clipboard.js\":\"26ee461c732e8bae\",\"/knowledge-medium/src/paste/decision.js\":\"6b31d932014bfb5f\",\"/knowledge-medium/src/paste/operations.js\":\"49a9ee3572753a89\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"53d38fac6c2f1106\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"3c90b5dd31fb8885\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"98cf28bcb5e6273f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"a9b46f47b7fd2ac8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"0dc02cdb49caf9e1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"d3b60f5ec4ac6cb4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"fbb7357e6b4b7756\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"79f5a92d51428794\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"792a72818705a625\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"8df74a418f8e6284\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"c19c8440af5b0872\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"e1fcc3fbc2088412\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"23de460803568e81\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"5f0845ed7cf58b7c\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"f1cd6fb1eafbcb1f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"8b690e493d9ad176\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"39dfe25e1f882d0c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"bfb568f91d21af04\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"390195f460e81bf1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"ede41673e56fcf9b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"ecd0c7590046a497\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"d605ab14d2c77e07\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"e752791dda4d618d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"c70354d3cc82343d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"b2d68ec4cf801c49\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"940e03aa00986381\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"b6b8f40845ff1fff\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"38fecaea91c81114\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"b0ad0a2ce4a92073\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"0e1a3d3def80e1da\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"fd3a27ad68b1a279\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"7afd419651ff8b6c\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"57c2b4e40b6aae55\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"02250932bd9375bb\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"d66cc54d0164d3ba\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"6c3bc86e5d204b48\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"4d453699374950da\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"507b3c6f2b527a90\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"01c9430e76ba9f3d\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"e70a6f8d94d10947\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"a6fea00a8bd643fa\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"621a7eb7eeea73d3\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"d368ddf12ac477d7\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"be06f601a6222939\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"eaeb4bbbc401015d\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"dab082390d4c20ea\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"879bc50ed249bcc0\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"0d52be1df124b5cf\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"c7cfdd899c22bb0c\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"d0b535b2eaefed28\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"fb9e3f823ad5b987\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"26280d2a0368cd77\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"5e4754e6dce39e10\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"851a8d63bbe974b4\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"5890b8c6bd8a4b40\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"60cd5e3fd63f332c\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"c0c73895fcb67fe1\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"f762e550c09b2125\",\"/knowledge-medium/src/plugins/alias/index.js\":\"7af542d8150151c1\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"bc682767235b33ff\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"7165cd03cc03e1ab\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"df4b08955feab7b3\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"aef385f726727d92\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"3f64d30fcce5a31c\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"28d08da42725a73d\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"73c1059c0b316dd3\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"392b3ff3111ab4d6\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"128ca48353251437\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"b510e8729ce3a16f\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"7eff47a0ef015d92\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"15dcb8d1528c04ca\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"5e291db6bca4eb69\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"7c3788d937973fa5\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"1778b7f69669672a\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"6eab530ed304fb28\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"c7e037c40afc5a73\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"fb6830ec215f41ce\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"71c56230c7fed6f0\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"d3279054442aa011\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"b9560784770bb939\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"51f742a2361e5eae\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"f06223b41f8d61c8\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"9fa6acab0c785941\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"96dc7b4c79d3793b\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"8262709872c42c25\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"4b07c72246d46498\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"0522be9c386daf42\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"116e903a5d6fc7eb\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"4ad611b6c6235424\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"9fc7244caa2cd621\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"f83dcb3289690e6d\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"4310657fda8dce30\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"b5fed22dd3ea4cc5\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"597c6be2b0a09a2a\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"65247ac2381ed493\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"11c5fd6271b385b9\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"d2cf63515601e37c\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"0c2f28521e65e8fc\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"a9e3bfce4602664a\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"a96a7892511cb787\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"c2d8802753f3d082\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"002716958aa56077\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"0ebda4797c8aa4ae\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"4474d0f7f1b016f5\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"e206116263514013\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"b9bc718333dcab11\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"483d17842310c48e\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"50fde82da66a63a0\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"dae3f35749b68818\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"1b2c929990da9c2e\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"15810097651a2be8\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"dc3797486378880f\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"71d6f0741b58f6a7\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"a7c60d1d01c5e150\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"0c98bb1b82c22f31\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"75b458dfdd0521f5\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"5ea375c46f95f220\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"e8bf769cabf47c4f\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"dc716ced0f02f4e0\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"8f68111107f68d16\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"b68d0db3176231bd\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"03ceb2baa2a87cfe\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"673d7d821b34abfb\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"7541fa6543e300f0\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"7379c83d8fbb6462\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"9de1cf4a07febe1d\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"f35b45ac7cc85c78\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"de35d7c99b6f3746\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"be72f1f764d15aaa\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"e0211f70f158b59b\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"06e7ad663ed24337\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"0d15917e3e27b366\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"1caddefb5f332978\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"0d23a382ff2a7bc5\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"710e4844edeb9d88\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"996f612b19ca4963\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"df3c45e5c7db6eae\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"31c6b810ff5df1bf\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"1301fb1eee6f07d1\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"0de079f8862993b3\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"84359a68a83cdce5\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"f974b27ec5030c20\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"0f3d24cf9d13ffdf\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"2d857ac797a19140\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"50d4c498713f04ba\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"ec8c6c9c1adeedaf\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"69858408f7f11e21\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"12064db05ef18a4a\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"f722f5660f00eafb\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"957a968f5c7e39fd\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"5d0295a2178d8e0c\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"8605390c01851fc2\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"519d1387a97f422b\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"feaa7866ac038128\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"12825c1cf7589dd2\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"a699253793735ce3\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"aee2e3fb76d2a8d2\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"fdd04e7f75629dcc\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"2e7ae6c1fde8e41f\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"1a04fd2a612eaa29\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"fe2d9491850e9f55\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"008b134cdc165c73\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"abafcfbfe67f7e52\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"c73d36f89f92fead\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"2d0c6c2bb71db362\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"b138001143df19a8\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"0cbb0521c5b2c5f8\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"b537486e8f8bf8fa\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"b2a48d6f8af7bfff\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"50cd8766982fbbce\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"5bf0241eb5efa697\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"7f213385dad32f42\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"885f9c1f8c0da5e7\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"2c4673d0ab55cf35\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"53fb75059bf7aeca\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"be74dee9ec09ca9a\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"69a5de1427524f09\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"f4d085e5259a079c\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"b7429efeb83a7b8c\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"ea923b9985282a7d\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"0418a672e1946eed\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"ffe3ae5cf1cc638e\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"1d506f59296218d7\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"5c8c97ffd0ebc7b4\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"54701629092b7d3c\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"bac1487d0970f478\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"0e1709f67351fe78\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"a971b494b62c6315\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"3975acb4fab632e1\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"3fa97f872c017151\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"fe99389db2cd0a7a\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"35a30cc714638598\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"712a6c15bce682a1\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"3650a88141292bfe\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"c858f6e2092fff98\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"b4fed84642cc14b5\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"f2d3f35ce5052ee1\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"d1101e97dcf12c81\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"fc0ff6b846bcb772\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"7218e2301519e9f8\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"684e179df221f353\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"0961f08451738766\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"c773c40d631ca4d4\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"2fd23be31a48d94b\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"74b7b21827aca3dd\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"c59f2c76997f0367\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"bf2ce1ad447afa52\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"6639fabfba5c3f35\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"3011a4060af556ad\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"a24866ac80af60f5\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"76e313eae92eadf8\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"f7aaf849aff40afa\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"4e0715c7549e8967\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"6ae7daf57ea9e682\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"97883d52b1b2dd78\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"2391cc8a8f9ac51a\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"c5ba489eafb0d078\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"78f031c05ec6f29a\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"6bfae1dd2faf352b\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"883b906fe8453276\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"0a022bd74cff3e61\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"ba664d73458912e0\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"b10cf77a724accfd\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"3a58b97423dedeb6\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"90b01dcffc05ccf0\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"bd4fe2a58d70d9f5\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"b6770ae0811aec17\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"84bcbc6741cc3d70\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"039494a80709a644\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"8c3ca9fa33cad320\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"edbe5981f4dd87ee\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"0e72568e32adab29\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"d8b5e52b1987db17\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"f113687a8dd0f8d3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"0a4aaf0c580f3f56\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a25f8e07f247f9cf\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"6ebe94324467b5e0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"dd53533599bf50ba\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"6d095583fed365ff\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"117cd6432fc06a42\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"816e9379d4d0c140\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"5f1d9863e4ea2a30\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"aa3399f17f056613\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"aa770c0329e4d902\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"3151596b30dfc85e\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"ce845402e3323aac\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"afb43efa5c2a5ca5\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"6df40145806b00f3\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"4f8d90790ccc4962\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"9dd9da5b28702ac7\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"cf342554efae091b\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"8183482c7a898283\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"21cd7e180ecde712\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"2d066aee29f3857c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"668f5f60e31a6ec6\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"92735a0c7fa3c6bd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"d3e71bea04b0adba\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"f43a1dc356481466\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"269e010449634412\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"1a3ec4b35fc59445\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"fb55b2506bae6ad6\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"85fa0e35e942c6c2\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"f38b96ead1bb017d\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"89481cf35e869e5f\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"d5a798bed187ed8d\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"7582caccafc2c0f6\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"2bc3262a3355e0fa\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"44c25139e6393211\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"8de8b79c6aeb50c7\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"a722e5258d1ef33e\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"c9bb2d4636082bfb\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"863573099ed87e5e\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"f62ac5185a5f9030\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"eff74403d99afabf\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"f19a094fd7fac67e\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"b0a3afb92ba6a040\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"2dc177fbce3f392b\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"f41a43361e266ca7\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"1becad8eeee053ce\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"0345d2ef9d369c97\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"832d8c0a7baca1db\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"5f456d4675c3dca4\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"c243cb6fbdc86b19\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"e570317bef096859\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"cb549aad088f2327\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"d1c1f2ee3ae108e6\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"d768aa8ff3348bc2\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"2e0e41bdcbb6f269\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"6389c76898a14f1a\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"42413e9613757717\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"e8888025c97efaf9\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"517b60e3c80f7c19\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"af5449cd61f8d517\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"1176b3f14258b040\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"8fd66bac7481a842\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"f4009f3a2688324e\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"21af687d01e779bc\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"e8113e8f5a1a025c\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"ecb0f548c661d359\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"6fc00949ed4c3b25\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"23817e9fba122b9d\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"3a3e0cf2f58db82e\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"521c107b4ff1b216\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"737bea2ecd911879\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"65933b9c078edcd7\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"0ea469f557eeb252\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"38b411a22ba6d47e\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"2c8f675f139a12d6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"059dfbed935b6e92\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"01df720b332b74e8\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"17b7f34ed78d44ca\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"2f698c88b9c1ba24\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"c903b674c86c227c\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"81591b8d4a3f946b\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"0324371a40d0e269\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"951073dabddbb86e\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"a3006e109ea72761\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7f8d83b08d4f6eb6\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"a646947e4d3be9b5\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"d148826f70f5526f\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"61ec4f365da57f56\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"a115118861d806d9\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"1543659adfa3229f\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"0657500d7103a87d\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"835e4e49a982e351\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"d75a3936dcd48fce\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"2b3b830df4ea52fc\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"3410dc74ec4a0159\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"89323d96d2e89f61\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"1447e35b1811ec65\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"5b516fd800d47c87\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"7b3a29e835bd04da\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"ad5421f830f93a93\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"0ba9902272d88c23\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"5dfbc4c23d0fbf4c\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"8e9c5cbf91319e0e\",\"/knowledge-medium/src/plugins/geo/index.js\":\"a190cbc75c83fc3a\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"2583716cb6d3c599\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"cd96744104621f2b\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"f63aa36f72593669\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"7a2dc3b39b092ee0\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"d5ebc1c835b1fcac\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"84a70d950d98e14b\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"37c12aca7b033b6d\",\"/knowledge-medium/src/plugins/geo/query.js\":\"a9f5632a1c1549fe\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"585e23ba6e9f0d2f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"a80a3a9f6dd99ff8\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"9283eef82f65f307\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"0f3995fb8daa8e88\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"0ebfe9acf6439be5\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"d612e7b535c55489\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"5fb5bad125110389\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"f765da438ad6e464\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"aa0eeedbcf7fd81a\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"16f502ea227eb250\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"eb2c2d287037cca8\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"5369b2ba36960b8e\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"36a0dc8f977a15da\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"6a0b8b79522a2b90\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"8133e18608f7195d\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"6831c72614281afc\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"8d22ab843f1d79a9\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"1f8d44d3fac1280b\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"4f6f4fe438d701ac\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"5825ff7b92348f14\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"17aad3922f1fcfc9\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"5b973e44dbec7f85\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"8344680a98a2e51e\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"7163291e97626dc9\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"7727b39ea075d42d\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"8c31554678910019\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"27ebc7e19cef2640\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"ef09dd826643ade0\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"9f7bb189418177d2\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"58b494d57fe12279\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"8f6a8de011e363b3\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"b7a3141178f5df2c\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"61a4a2fc0daed3b5\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"0ed05b25ae378f26\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"14e9e517948d8724\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"610d3bf0fbf44925\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"fcd00c78b13b6a8a\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"8603eb419946cd0e\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"d33ce4f4bef21ed9\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"10ffabebbfc0af90\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"86a5d6f68ec85712\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"8a2118e7fa8e5669\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"2e35f0532f07fea7\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"b807d0554287bac0\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"af2391a4f56d06ee\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"99ca8921d7b5b4a1\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"59179323ab85ed72\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"795048efa8823e0b\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"3d50b8ca97aca22e\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"f59ab4aa4ff2bb07\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"6b878346864fb288\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"49723e37c630a64e\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"38e1358e78d86931\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"7253d4adc683938b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"9a28780f3cf79512\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"0563878776159809\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"0d95daf0a13008f6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"0cf710be49dba40b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"5f68b25be7491909\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"d02fe102d7229eee\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"5b22c1ecc454684a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"784b63e0add6e102\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"0a21b15daa5e9022\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"12cb0a6d834d236c\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"75a356dd5fd70424\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"e3a3363266f48acd\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"8fe010e0e5470ef0\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"ac37c93f13ca1d5d\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"13cce0501b9cab19\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"ee59df449e616ec1\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"1c44b182a78e70fd\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"ed272784a60de6f5\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"1712478fd2a6103d\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"31116b0c9ae3bc7c\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"c460b1633f236b5b\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"2382d1c72d1ca612\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"4a846e5ff574d05d\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"def1f325fd9768d1\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"084b227a9905a07e\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"96a6c908edce678c\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"0d193c809fe840b4\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"88dd97a82ff4f808\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"c46be3e3d153b212\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"d1775b7be276fcd0\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"fbc8334c3706f6bb\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"c14e8e618fb40384\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"b3b6185a4bfd02a0\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"67a183f525bb2c64\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"3608b34ccddb6753\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"92bbf68715750bf5\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"8af1149f3160b420\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"05c2a9d879e222f2\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"6e64e3dbcab557fd\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"09f5f1a22bd03959\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"dd391472d978ccfe\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"dfa0d0de9ac049ff\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"06ea26903d5c3629\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"fa733548425c8ae4\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"c94623eec7970a2e\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"4920f190c005e1bd\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"3168697c5d89c4d7\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"f033a3cb8576efab\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"0237acd7c18a553e\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"ca387ff85afd6a8a\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"a638c76e8a56ffde\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"09f78e56cb1415ff\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"925a34462dcae6b9\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"0b43f0cab70bc7d3\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"c13e9d9e7b5d4a77\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"18a71dca43b6c2c0\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"cc0a6095f00668ac\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"59c205e2d6d7348a\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"4dae8e66ac42111c\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"f92420abf7b710a7\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"ea3dbee8a9e0ff4f\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"29ccee2bcf7f3341\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"af2346ec09442163\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"5a2c5383f6eb1295\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"255299e536e27a75\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"6090ec4b552320df\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"079ecea822b96fe3\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"f4d7d3c4e96887f2\",\"/knowledge-medium/src/plugins/recents/index.js\":\"596668b6ee9379a7\",\"/knowledge-medium/src/plugins/recents/target.js\":\"34d011f04f5655df\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"5e3bb38164aecef3\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"7fbb7cbc5b17839a\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"db29b5b189f654a4\",\"/knowledge-medium/src/plugins/references/index.js\":\"bdc4e4ae9355d40d\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"43b581523252b34e\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"b8ddfa77b07cb9ff\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"39dd6505d2a66949\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"c9d3b8d66b361647\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"ec34fa72c73c4530\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"340a9720a8c974ac\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"d1ff290c7932b37b\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"9eddb9cd9f1d01c7\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"cf8c5f9b0e27f29e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"8f2cbca6a838d099\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"d2ab3d7efb55f3c5\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"5f1c8d168b5d493d\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"11f2e9c215eb781d\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"8f7496cfb8e4d3f2\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"e062d3995abefd24\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"030d490a0ffe7f73\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"287130d171941f1f\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"0d8e24c1e9d038cf\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"49160bf65534b1c5\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"47a1d7349aa22ce9\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"a3f1ef6ce511b004\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"8d62f96ecb8aff94\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"af765d204cbd78e8\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"2b804e4bccd20b48\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"48c38da9a8861552\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"c6a3aee8cc353dc6\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"a920be816b885e77\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"5f2f69bb524ed9b2\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"a0cda56571842754\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"fdb40802d548a11d\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"fdfac75340d0345f\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"ae2768dbdbdd0fbb\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"9fb64831371a960f\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"63453eef825dcd37\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"69037dcf1aed242d\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"b36a7f2b059b713a\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"efc7a9d318e034c3\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"a6297ae7844edefa\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"85a7c54e9531b8a4\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"a1312b062298a759\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"32600c69c405909d\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"86549fe904ca30ec\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"e2311353dc520bbf\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"1bef37c75e25287f\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"215a39e0764ea039\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"422f1180b61fbc8f\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"99f83419bb763ff5\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"4975c48fba56ffd5\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"24af7c560de283b0\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"8cde9cc53af34580\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"a742b559cd8bcee1\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"1fcd1128a493e3d2\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"659a27013c23644d\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"1f1cbd50071b5fad\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"f7154470dc7b031f\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"224d4a926efe5586\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"f473a30af86631da\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"69250434437441d0\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"991159889402db86\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"561b09b85d7ad669\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"113a119f380f954a\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"7a2c1514f62efed4\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"792ebad80ec8b8cd\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"0072891fdb830f51\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"6a5da05f13adc02a\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"2b9351b0807c8c03\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"4330aaf7d7d01785\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"e166d6950e1178da\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"06dd4d66a8517b19\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ae291c6a57863fb0\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"992686aac148631c\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"e352bab4590447ab\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"ad8eb320eb1719d1\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"0fcfcc461310bcd2\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"9a277a12f34470d7\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"4fae80c3dfa0b8c1\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"a3240c768cbfec2a\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"6cbd9cb08cb8993a\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"406c450c8dece331\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"653ad0f05540a6bd\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"87a33be66b091b57\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"c7d3fc3e294f2fb7\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"61330a0832675640\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"73aafdf6533b0ba7\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"362329d7d6dcc283\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"06266b73772a5248\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"f47bb5601ef02c07\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"ae7766d5c4294e64\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"dc3b0f39aea54bc4\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"5dca1281f3349db8\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"f21061bea0027319\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"733bd7f3ad2c136f\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"2c649e11c8b2e8b3\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"afb0c353881805a7\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"366146694f4e2011\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"aa57eda224085e3c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"329054ff39f5cd4c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"75606e4cb352093c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"9e544ab943f7d274\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"d3de127fd16662d5\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"ea091c09e3231cc6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"0b00e5d3f44c3d1e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"95d643f31fc9d0b7\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"819114173ddfcbeb\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"458b7f9765b27c70\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"44f8f5f60d23d8e5\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"01d784f56c82363c\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"272324191243c040\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"79ce4ad7d3829d3c\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"a848abd9384bb171\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"8c6d2f86ea16f933\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"ea94215c2d9cc651\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"2c8f0aeb51e08418\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"97843721227af2d5\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"ebfac0984c17e349\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"b216d26d87a68037\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"3b4c1e736904f704\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"60e0c92c4b55c20d\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"8044b6b4aa37257b\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"9e8d6ee6d6999350\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"92c9837003437d34\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"76f575f698e6c863\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"70644fbfd28899cc\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"eb15ff68466c738b\",\"/knowledge-medium/src/plugins/tables/index.js\":\"e80c15a479459960\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"11020a4be58b4784\",\"/knowledge-medium/src/plugins/tables/model.js\":\"ac7621a90f7151fc\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"3446925dc7c4a5b9\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"271e8ac2096e38b7\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"ac86fa72137c0dee\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"40866df331862883\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"b15d59e80a4d0dd5\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"460cac6457527982\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"d4602fdf3f8b2220\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"0831058e32b80c0e\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"956fbc7031a89021\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"e58f78235a43dbaa\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"4a7af627fb0465f4\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"047a3c10f30b1060\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"200cd44092a24c60\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"e4a72eb07180fa74\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"f0dd68f6e2a10c95\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"986d39e491b8a861\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"bfc080fd62a0b0a4\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"e6e49b86a8eda57e\",\"/knowledge-medium/src/plugins/todo/index.js\":\"a7665cd72040c6cc\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"982449a354c55ab6\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"c03bc3432a8fd332\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"fc384232c8cf0019\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"8b789a632367e806\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"2b606eb124e491e9\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"3f9b8e447d90325f\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"5bc799748cf01fb9\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"deab4c686645cad2\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"43a9251e1bc11e64\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"fe7ee365b73db80f\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"b58d683c899e987f\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"a428f1748224a2d2\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"1313e54eda55b137\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"cf2a68cc594063f4\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"e39b9b35f2a74ebe\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"17a85517b17ab659\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"076ca585e09f1a72\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"c37e6f93778e37a0\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"3fc2555e220f9135\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"e01c9600d318cd57\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"af7a2263772ef73f\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"4b69f1773edb44ca\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"8c17ef677e564656\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"5e65579114a66906\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"ce0c8020823dd000\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"36b8ad47895ad651\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"e5bcb3cbcaaf281d\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"90ef65d03b96d6b6\",\"/knowledge-medium/src/registerServiceWorker.js\":\"328d85adcaae44de\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"7d40e30450bbb340\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"fb19c651bb62b269\",\"/knowledge-medium/src/services/authStorage.js\":\"15d53cc566c97a57\",\"/knowledge-medium/src/services/powersync.js\":\"7f0519dbc36b2203\",\"/knowledge-medium/src/services/supabase.js\":\"c45289e6e5869fff\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"0177b0142124ea76\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"1649326b2136c1b7\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"f168d66a551730fc\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"dabf56e06c41e91f\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"98c8d971cd139750\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"36659d8a2ec849ee\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"ee9e5412efa9e8ce\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"6e69b6eb5cfea6ce\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"3daa0662a7f503f6\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"62695ae7137a33e8\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"13de6ff7f0f567f8\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"42da7046183c869d\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"82e4420705a0636f\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"b81ee6a12646edbb\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"4aeea48fe579334d\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"fd84c6d28f5bfc51\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"ad865c18a1bb1815\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"6898b157307c75b8\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"a883ca447dfbf146\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"6f7856cf87e40e23\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"f1f31ac073b13a6c\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"503b1420e33f1abb\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"94defbb650bf9592\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"1556c373995e81c8\",\"/knowledge-medium/src/shortcuts/types.js\":\"e4cc249c641b97af\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"3be489552443a0c2\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"d8c4e77cf3bd2d53\",\"/knowledge-medium/src/shortcuts/utils.js\":\"417a03c31403c59c\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"45a3d5d5a051eea5\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"13ba191d4a980fc7\",\"/knowledge-medium/src/sync/byteTransform.js\":\"99643e2909aaf4d1\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"5b4bd15155ee3c62\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"a8212ad3890bfd64\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"a30f2d79ea9d9740\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"14b0b03b743be14e\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"0f00a1489f25f5f1\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"8270aa43e87b8232\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"1629e4d7850d0459\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"633194bb4daf44b3\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"52aec64107410cb5\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"cddb883544b722f2\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"f62cddbf114b8ed2\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"cb76ef9c1f694fb6\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"6f162d7ba23a4d22\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"606f24bf3ba03503\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"076a5f772567e849\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"10655cd85ba9d4c7\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"fbfce18bf1ce16c9\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"0ffd6fd71af4016c\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"5c14d833cee0ae74\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"42d2e59f4d931e01\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"d9d0d1bc15521eb1\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"7376b15385213813\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"5073f7403f556fbb\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"1ff1d785f2db8de4\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"be07de723e0a698f\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"dc4d0360a8f160aa\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"165ad9807a6eeb31\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"c2d2a18b3f174cc1\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"5ebaa0bada2b3054\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"bd2137062171d7a0\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"43f876759f61b285\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"8a4f154f1e22bb96\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"ee132007f04e7b8c\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"1413284ac039a021\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"a1fa9c5f0f3ff548\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"e1f63e74aba64ae9\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a67294b5b0f2a50d\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"3e2daeef8800b37b\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"3fa2ec3c4a3a71c2\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"86b86d7574ba3d90\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"6092257d9328103f\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"637c51d0326ee25c\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"8a9ae5e73221a19b\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"89ee5d4e3d5447c3\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"68c49213dd6caa86\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"d64072108e32814b\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"a8fac065912ad2e8\",\"/knowledge-medium/src/sync/transform.js\":\"4f855baccefd2c40\",\"/knowledge-medium/src/themeBootDefaults.js\":\"69efb1a72dc6cfab\",\"/knowledge-medium/src/types.js\":\"27390bb84720483f\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"e6c70f617489645c\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"96ea275752011416\",\"/knowledge-medium/src/utils/array.js\":\"6bd636013ade4fcf\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"e207e22fc76ed8cf\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"8b452d262d44b752\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"fb6f7c06b52bcd71\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"1aae5b86ccf98f92\",\"/knowledge-medium/src/utils/callbackSet.js\":\"11c96f712621248d\",\"/knowledge-medium/src/utils/clientId.js\":\"0ca6ac7bbe9360b2\",\"/knowledge-medium/src/utils/codemirror.js\":\"36249070b5f5f510\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"f96eb6468da4f16b\",\"/knowledge-medium/src/utils/copy.js\":\"7cb49bae5fef4d46\",\"/knowledge-medium/src/utils/crc32.js\":\"cf143a7ae0d522d1\",\"/knowledge-medium/src/utils/dailyPage.js\":\"558450b45bab2f30\",\"/knowledge-medium/src/utils/dbForensics.js\":\"674a1a0727b1c424\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"131508db8a837089\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"5b75b1eeaba43564\",\"/knowledge-medium/src/utils/dialogs.js\":\"472907482dc2fb1e\",\"/knowledge-medium/src/utils/dom.js\":\"3915f676f3a047b8\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"702aa6c868d6e169\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"22dca9a590363038\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"e44b7668a49d5c8d\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"077f42a58b50edf8\",\"/knowledge-medium/src/utils/flipSlide.js\":\"75cf5cbe653cb91d\",\"/knowledge-medium/src/utils/fnv1a.js\":\"943691e220902092\",\"/knowledge-medium/src/utils/formatBytes.js\":\"dd97b86ce38e94fc\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"19a77a68125a9f3b\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"78cdc865632906cd\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"0b1371b9df0339d3\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"73120eb434c985fa\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"f15e1613b6af3738\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"8ff72e3c69c0e066\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"28f14ac6bc694bc8\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"61312ac1cea4e234\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"e2ff761aa2a10118\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"ab19b903d1dabcf6\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"5ab79b4cec80a6fa\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"2722823bb6d76f20\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"44c4dfd1f871d223\",\"/knowledge-medium/src/utils/markdownParser.js\":\"6b03800ba8081044\",\"/knowledge-medium/src/utils/memoize.js\":\"140ce00b14866358\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"d960bbf3d0e9ff15\",\"/knowledge-medium/src/utils/nameList.js\":\"9c509c19e6ac8949\",\"/knowledge-medium/src/utils/navigation.js\":\"6b19b4f624dc74f9\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"3b0635f4dd064f12\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"a91076034aad541c\",\"/knowledge-medium/src/utils/panelClearance.js\":\"d1356d4eeb1302a8\",\"/knowledge-medium/src/utils/panelHistory.js\":\"5058c89e2d61a274\",\"/knowledge-medium/src/utils/panelLanes.js\":\"c88b8832260b373b\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"edaec5920e52818c\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"f8ef6979192c01e4\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"00727797d23c2093\",\"/knowledge-medium/src/utils/platform.js\":\"14bae9b2a8e41a81\",\"/knowledge-medium/src/utils/pluralize.js\":\"0d862e494592336b\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"d944dec1493c20e5\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"07dcece2f85e6393\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"eaee76f49acb4ea6\",\"/knowledge-medium/src/utils/react.js\":\"1f5b6212af7511ea\",\"/knowledge-medium/src/utils/relativeDate.js\":\"1a5fdc0df502858c\",\"/knowledge-medium/src/utils/relativeTime.js\":\"733b7f2a9e51c77d\",\"/knowledge-medium/src/utils/renderScope.js\":\"8cbfb8b2fa1da497\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"b31c041131292c14\",\"/knowledge-medium/src/utils/routing.js\":\"266b1c9edb303550\",\"/knowledge-medium/src/utils/safeMode.js\":\"a6d8e65311101986\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"70d2f93ef4013b84\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"549a9f1585642347\",\"/knowledge-medium/src/utils/selection.js\":\"90a3a7006af21713\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"1a01ead587bd7bcb\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"b635075966105255\",\"/knowledge-medium/src/utils/state.js\":\"55394823aab1be5e\",\"/knowledge-medium/src/utils/string.js\":\"950d4d77eef40ae0\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"3a39ed032cb7f669\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"42bf97bedc920fd7\",\"/knowledge-medium/src/utils/toast.js\":\"1bbd734e32ba44a4\",\"/knowledge-medium/src/utils/toggleStore.js\":\"396fc95bee763821\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"09c8af6042bf45e3\",\"/knowledge-medium/src/utils/userActivity.js\":\"de4fabe589049955\",\"/knowledge-medium/src/utils/viewTransition.js\":\"2fae6c291526382b\",\"/knowledge-medium/src/utils/viewport.js\":\"e22cfb3e068ca1df\",\"/knowledge-medium/src/utils/webLock.js\":\"3afc988809d84555\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"6212e46fc1cb5bfb\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"2f337def65feefd2\",\"/knowledge-medium/src/utils/zipArchive.js\":\"963daa3cff342947\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"bda90683fce861ee\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"28143638407d0843\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"01e6ec6631027092\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"b56c49af137eac27\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"236effa6194f7647\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"1be1bcfcc4f7d842\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"b83b78ce2a9fd9b0\",\"/knowledge-medium/src/vendor/react-dom.js\":\"7e89b8c773020ee3\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"8a350d8723311e99\",\"/knowledge-medium/src/vendor/react.js\":\"2ef0a020b1094791\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

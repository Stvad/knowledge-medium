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
		buildId: "dcbf2cd7ef39-034dcde2",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"4289292ff4402598\",\"/knowledge-medium/index.html\":\"4289292ff4402598\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"7599f0088f3bc2bc\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CKxQNUF4.js\":\"010c6ba871082601\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"ae720715fb7c3229\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-fc2dBSsE.js\":\"e66059a75f433243\",\"/knowledge-medium/chunks/FacadeVFS-JKc326oP.js\":\"448de5318c85f4dd\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CMRRZn5M.js\":\"fa32419b25099bc8\",\"/knowledge-medium/chunks/MemoryVFS-CQUp1iv3.js\":\"d3e36fe3c14d4eb5\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-B53ZLn9z.js\":\"4e34bd10b0bbd23a\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BUXVcfHd.js\":\"61461353c509a17d\",\"/knowledge-medium/chunks/Preview-B6gbWhGN.js\":\"5b498548afe34816\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-CC52Z8tZ.js\":\"7156f6b3d541ff98\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-CM1FxtFN.js\":\"0ed4339c2f8a42e0\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BEh-qiTp.js\":\"ae8302c819bb50fc\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-BMlSIY6N.js\":\"85558165efb1a97d\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BKeA0TPS.js\":\"7d30c539ef60134f\",\"/knowledge-medium/chunks/react-BXArFM4Q.js\":\"ea6a63c52c3bbba3\",\"/knowledge-medium/chunks/react-CQawDghm.js\":\"33a372c008238c09\",\"/knowledge-medium/chunks/react-DGdPv4_P.js\":\"05ddcba530bf135c\",\"/knowledge-medium/chunks/react-DMMIz8Ve.js\":\"60ce86b93ddbaa57\",\"/knowledge-medium/chunks/react-DhFXRDDp.js\":\"0dcfb8ee0aeea396\",\"/knowledge-medium/chunks/react-Gl8HKY5Z.js\":\"740d3adc3deb7a2d\",\"/knowledge-medium/chunks/react-X8iUq7jV.js\":\"9440c09382e3999f\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BJammggP.js\":\"3232fb56d28ae6be\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Dx7iKyYu.js\":\"e0dbd80b952e7265\",\"/knowledge-medium/chunks/react-dom-server.edge.production-8T219S6O.js\":\"180e6c971e6bc09f\",\"/knowledge-medium/chunks/server.browser-g-U9i3wY.js\":\"462364da3a8ed520\",\"/knowledge-medium/chunks/textarea-D9y2w-HG.js\":\"c66193b976f5854e\",\"/knowledge-medium/chunks/ui-BWyUJbm_.js\":\"902664e740d2c1e6\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"56e7feec7e9319db\",\"/knowledge-medium/src/appUpdate.js\":\"02e9156b02165fe5\",\"/knowledge-medium/src/appVersion.js\":\"c6ebde19cdf764c7\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"e2816bbf13274988\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"eb722c1081d44f81\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"b457c65af041fa85\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"630e4c43a0844364\",\"/knowledge-medium/src/components/BlockComponent.js\":\"d714c64895d4cc19\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"3383b26df907737f\",\"/knowledge-medium/src/components/BlockEditor.js\":\"c486226552bc02ad\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"7731e567f2aa7f41\",\"/knowledge-medium/src/components/BlockProperties.js\":\"b44c50417420f7ed\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"997442a9a2444f80\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"95d9f862a4c54e8f\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"0cdf9bacd255941d\",\"/knowledge-medium/src/components/DividerHandle.js\":\"f12fa99ddfcb66c1\",\"/knowledge-medium/src/components/DraftEditor.js\":\"69a82046c6bf1356\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"cfbc126bdd817833\",\"/knowledge-medium/src/components/GutterPill.js\":\"73c7dae0fbee263f\",\"/knowledge-medium/src/components/Header.js\":\"e7d9aa6f5574be69\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"b21cbcf9961349d3\",\"/knowledge-medium/src/components/Login.js\":\"66f229eeec5775ef\",\"/knowledge-medium/src/components/SourceReview.js\":\"e2a5fa440c3f9038\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"9236c7a658c22336\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"6a7d5b8c1ef6d642\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"be4277e00606e244\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"27c810afe5487366\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"e4d9a78f6f286215\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"1f99a8915bc146c2\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"2f84fa96346bd7f6\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"9493f6b95970babf\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"e61b4da9672be0b6\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"67b1fd230173f545\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"8e858ce6f9f54a79\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"b0c2bcee1f9490dc\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"167370f8995c50e0\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"a3a4af2c8b075877\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"a0ced18610e40e8a\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"74a4f793def9644d\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"a141624ff6b607f3\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"f8b77d67dee56dee\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"d9288f82364e0e5d\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"3b28b910ba9ebd82\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"f4cc5d554f59ccec\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"78733e9c6cded18a\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"d3a3723d835c6093\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"1ea519adfe2cdd60\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"5bd47a02a1489432\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"ad2ce8d1f070deee\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"3d785bc508517a4b\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"eb96a11b808367f8\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"3137ae32445ef63c\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"7d34ca3f7b27e7bc\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"3de152fdbc13f67d\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"13d335712780ec49\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"ac759a8a3a851b96\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"68e68025132bc1ac\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"dbde3912126fe3d5\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"ad94b96f1b9acf5e\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"5d99392c402d337c\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"c6b75ac5ffb958f4\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"18d1d656869b9c11\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"437ef8daa5c55a89\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"dab3e1f993974898\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"10ad8046b004ebc9\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"1a43abcfb9700f3a\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"be44f56c237bb60e\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"cf65ea3ab67e6f71\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"54f4fcea2f8dbfca\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"05b7224efe5c6aae\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"3d744850ba97d09e\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"4451a2721877b81e\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"917bef2f3af4e570\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"1253243268aa08a2\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"3657124c07849266\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"b869171957a68eef\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"865d9c09d9a1a664\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"5636a55d25f88009\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"283ae444b2577234\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"91bcb50abd621815\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"2161aabf1f4ba670\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"9b86714f37c41afa\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"28a7f9f928af47bb\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"fb449737f20a0254\",\"/knowledge-medium/src/components/ui/button.js\":\"b4869c6fb83c2c72\",\"/knowledge-medium/src/components/ui/card.js\":\"803a5e35cfede865\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"f7f63cd16b1aebcd\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"84c4b4bdcd2a98c7\",\"/knowledge-medium/src/components/ui/command.js\":\"0dbc6fd0835f6991\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"424b0bab611a5bfd\",\"/knowledge-medium/src/components/ui/dialog.js\":\"cf3b3de47dd0b493\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"3ad6652e7359d7fb\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"d16fe73ccf957800\",\"/knowledge-medium/src/components/ui/index.js\":\"dd0838d1759d27cb\",\"/knowledge-medium/src/components/ui/input.js\":\"44c9a3daa2cc9b32\",\"/knowledge-medium/src/components/ui/kbd.js\":\"729b251fb04754d4\",\"/knowledge-medium/src/components/ui/label.js\":\"ddde6ed1fa74274d\",\"/knowledge-medium/src/components/ui/textarea.js\":\"708f94f7d61cfea4\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"013be73bb985d8e4\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"1b9f270b87d044db\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"5359cf39a2a0040a\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"8d9ef8fab262e8ed\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"4d9a5cb1556e3af3\",\"/knowledge-medium/src/components/util/error.js\":\"89cee21ec5967eec\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"8f95fcc7d5fdad4b\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"746209d2dd260e95\",\"/knowledge-medium/src/components/util/suspense.js\":\"acb5559b2f36dfce\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"b072a6daeab3d8c9\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"1b67f9b4f6109b88\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"5ce1f02a4517c0e7\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"7a0035cc9225f9f3\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"bcb3eccd10b77005\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"a30597f6d01df694\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"455123762f165e1d\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"021fb14fd1d523fe\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"17fda438697898ab\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"a99392252c6d19e7\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"8bd388f6e0fcf5c6\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"6ac335864959e554\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"b8db2697d7b30839\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"6c7e45691a0cd782\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"126f5138dc6939da\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"98c76e5ff6f4a0cf\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"90174aecd89fd82b\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"9feb85ad6afceab4\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"0d632af651b9a288\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"54adfc6b7f5216aa\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"451f045ac4fa0c62\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"f9e15a9df9923f4a\",\"/knowledge-medium/src/context/block.js\":\"b4eeb5bbbfa75ea2\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"0f8c394e49a6896d\",\"/knowledge-medium/src/context/panelControls.js\":\"e3ba21201ad8247a\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"73d27b00d91e55eb\",\"/knowledge-medium/src/context/repo.js\":\"a2fac484c40c9281\",\"/knowledge-medium/src/data/aliasClaim.js\":\"b146130933440172\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"60384335a17d9eee\",\"/knowledge-medium/src/data/api/blockData.js\":\"712b4f3ed4f32742\",\"/knowledge-medium/src/data/api/blockType.js\":\"4903a382b7ccb1d5\",\"/knowledge-medium/src/data/api/changeScope.js\":\"f6e81fe83cd693e4\",\"/knowledge-medium/src/data/api/codecs.js\":\"def3205fcfacaba4\",\"/knowledge-medium/src/data/api/derivedData.js\":\"fe26a93697751948\",\"/knowledge-medium/src/data/api/errors.js\":\"9a434d3e5d51c439\",\"/knowledge-medium/src/data/api/events.js\":\"0f8208bace2614e0\",\"/knowledge-medium/src/data/api/handle.js\":\"4e4d0c564f23643a\",\"/knowledge-medium/src/data/api/index.js\":\"669b96b32fe0c6f9\",\"/knowledge-medium/src/data/api/mutator.js\":\"39a864abcec2c4fa\",\"/knowledge-medium/src/data/api/processor.js\":\"b93d8ecd856ea370\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"2b2de212a0fff23f\",\"/knowledge-medium/src/data/api/query.js\":\"7af9a3a4ac2095ec\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"671c400f7660777d\",\"/knowledge-medium/src/data/api/schema.js\":\"4e4d0c564f23643a\",\"/knowledge-medium/src/data/api/tx.js\":\"4e4d0c564f23643a\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"2e0f256b9cc9bd42\",\"/knowledge-medium/src/data/api/user.js\":\"2497545e6ac903f0\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"3b2f0d3fbd4293bc\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"d2e168da9791f1aa\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"de37abf6cb8fa837\",\"/knowledge-medium/src/data/block.js\":\"01f54405e9da884e\",\"/knowledge-medium/src/data/blockCache.js\":\"47f32d10b8e1777d\",\"/knowledge-medium/src/data/blockId.js\":\"fa2287eb7559877f\",\"/knowledge-medium/src/data/blockLiveness.js\":\"0d5fa62b5abf6f2e\",\"/knowledge-medium/src/data/blockMerge.js\":\"12205da72beb2ab4\",\"/knowledge-medium/src/data/blockSchema.js\":\"63c26fb54e34f288\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"43a37897db12d8fc\",\"/knowledge-medium/src/data/blockTypes.js\":\"9bba0b442ee0f807\",\"/knowledge-medium/src/data/childrenView.js\":\"7f4ace50f3707c68\",\"/knowledge-medium/src/data/clientContext.js\":\"e4e3e52705952595\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"68c2c7bf19590c56\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"5f52331ace77f81a\",\"/knowledge-medium/src/data/derivedIds.js\":\"1b8a649168c7c714\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"e28ba43cdea788b4\",\"/knowledge-medium/src/data/facetBridge.js\":\"3df9b2f99664b535\",\"/knowledge-medium/src/data/facets.js\":\"ad09c7ee6e80ec26\",\"/knowledge-medium/src/data/globalState.js\":\"ea6c26baba9f4db0\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"28c4b22dce4aa06a\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"10225a87ab21c2ec\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"a097a13a133cd2ce\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"2c98e8456a48e946\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"25ef556626080c37\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"cb16eee9f95de874\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"a04ac4415cdd8c67\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"3b59730b69498269\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"c08455b11956bd12\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"98c85f522e23da1b\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"c7dd6619d09173c9\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"d5406b5104e1428c\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"27658252ca70b9d7\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"48a72819804e98e1\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"da9b49e0d0a6fbec\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"76d17ace82a60d46\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"e340b06635111679\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"44b27d71f179c93a\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"2c0086ccd41fe9c5\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"63690a057fd402a7\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"d185cc2e1bcdca4a\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"20b7e3225089e2c3\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"0b8227cb14c9000e\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"124e6d285d71ae9c\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"761492d8f28f17eb\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"097888a0079df5e3\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"902c520b0336ae74\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"3e952eeac4c2c073\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"55d2a4c36814a415\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"6dd746dc9356134c\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"e9f55d34c2acf2d8\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"b26695e67f24a2bf\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"38b554b812a8f0e5\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"f7eed3ee9527477e\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"4bb5cbfefc1165f7\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"0939542ce126275a\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"28ff5ee0ca25ccce\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"52b2664030ad66a1\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"e4f3f705317a5237\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"a073e69ce3134aeb\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"24ebbc3222dee826\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"90cf25f607d96b48\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"6d5679873e99f851\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"bf8dd7ded667da0d\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"4a1c1e2762e7cf1b\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"2e696507c9f993bf\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"7354e631a5aa0b41\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"108fe09f4c1c091a\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"34007d9cf0bb6d53\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"451f73800d8b650c\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"d305b46093387420\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"0c5cac0aff78e33b\",\"/knowledge-medium/src/data/invalidation.js\":\"79c98616fd86d2be\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"f4ac06eb4f913e21\",\"/knowledge-medium/src/data/kernelPage.js\":\"2b82428e5ed904a6\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"7b8675ebb9954fa4\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"8732c7b5bd06410f\",\"/knowledge-medium/src/data/localDbStorage.js\":\"cbb85d65321a739d\",\"/knowledge-medium/src/data/localDbVfs.js\":\"60494f4f5c0ceadd\",\"/knowledge-medium/src/data/localSchema.js\":\"61e59d8028185530\",\"/knowledge-medium/src/data/maintenance.js\":\"0cf90e6b3f57bf22\",\"/knowledge-medium/src/data/mergeProperties.js\":\"88db48eba906f0fb\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"df094dc49b1052c0\",\"/knowledge-medium/src/data/migrationsPage.js\":\"933b48c8d1dbaeb8\",\"/knowledge-medium/src/data/mutators.js\":\"ecfb68dadea61456\",\"/knowledge-medium/src/data/openEditorState.js\":\"f515b385bb05f422\",\"/knowledge-medium/src/data/orderKey.js\":\"da4c90856f8a067e\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"d108538ea17206ec\",\"/knowledge-medium/src/data/outlineSurface.js\":\"298ced9e1b2c06af\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"b05e67013d6871a2\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"c9e622727a2b539e\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"17e92ddda4f57907\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"31beee8ef583bc4c\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"26154032fd8f2b30\",\"/knowledge-medium/src/data/properties.js\":\"1284fe94a795b649\",\"/knowledge-medium/src/data/propertiesPage.js\":\"d25625348e0344fe\",\"/knowledge-medium/src/data/propertyChildren.js\":\"233d130792d851a3\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"3640d5fb585c392a\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"742dd46fbcd53edf\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"29ff8b6c7a250248\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"446e7ce373ae08d9\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"783601e06eeaaef3\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"4489f42264eb6138\",\"/knowledge-medium/src/data/propertySeeds.js\":\"f9047aae8db1c7a7\",\"/knowledge-medium/src/data/recentsPage.js\":\"e4eaecc4c237a8f5\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"1683b6d5c43f5582\",\"/knowledge-medium/src/data/referenceBlock.js\":\"c0b00bbc71e1d188\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"771ed13786367a44\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"67384242b16b3e97\",\"/knowledge-medium/src/data/repo.js\":\"6532046c7a2d683f\",\"/knowledge-medium/src/data/repoProvider.js\":\"688ba956a3f2105e\",\"/knowledge-medium/src/data/rowProperty.js\":\"8fb2e4ee9a851ffd\",\"/knowledge-medium/src/data/searchFilter.js\":\"21e302b20a77b159\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"73925d26e9174145\",\"/knowledge-medium/src/data/stateBlocks.js\":\"6bc363717c4b501d\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"33809ac4cce54370\",\"/knowledge-medium/src/data/structuralInsert.js\":\"e852640ed3009d85\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"269d4c23c2701a05\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"2a2c4a4e072e3df1\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"70effcadb1554fd2\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"a4fe141d2352e663\",\"/knowledge-medium/src/data/targets.js\":\"0aa23c2506e27102\",\"/knowledge-medium/src/data/typeColors.js\":\"7f0e696875028320\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"dd4b7914724d4f54\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"5ec3388639717280\",\"/knowledge-medium/src/data/typeExtraction.js\":\"98728bf260060025\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"f0332dc3e04cb241\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"1632b0916a3d3773\",\"/knowledge-medium/src/data/typeSeeds.js\":\"43dbf7598653aa2c\",\"/knowledge-medium/src/data/typeTagger.js\":\"0499cb1503ac0f40\",\"/knowledge-medium/src/data/typedRecords.js\":\"8ee78209df0b6193\",\"/knowledge-medium/src/data/typesPage.js\":\"6fde5ccd1007b99b\",\"/knowledge-medium/src/data/userPrefs.js\":\"8e8eb183f4f515b6\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f3828328f2631aa3\",\"/knowledge-medium/src/data/userTypesService.js\":\"20a857a926c4d425\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"25fecf0dfe76521e\",\"/knowledge-medium/src/data/visibleChildren.js\":\"6ac9f49be26e96a2\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"0e4cd9ce58ded5ce\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"09616c000e8bfb67\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"b8b733a0c12ad7b3\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"22d908f8c96fafdc\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"e3f020a86b460df2\",\"/knowledge-medium/src/data/workspaces.js\":\"1f18f49bc7abe91c\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"d1a91dd08efaf7da\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"704707f505d97c06\",\"/knowledge-medium/src/editor/atTrigger.js\":\"cf9e11183af0fa1f\",\"/knowledge-medium/src/editor/autocomplete.js\":\"7b52645db02d8778\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"392b92f83e6d3773\",\"/knowledge-medium/src/editor/contentFlush.js\":\"dd1a559c02a9506f\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"b368367dc3e690ff\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"eeef56c799352ce8\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"fdbd13a4c57da513\",\"/knowledge-medium/src/editor/insertImage.js\":\"dcea22ee160e569e\",\"/knowledge-medium/src/editor/openReference.js\":\"8ee05f8aee9bca69\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"01f1624e6660a177\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"729ad666cb95ec73\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"7b3c0ed9f16a907f\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"fc1056f90d654a3e\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"5157b82b830ff7a5\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"a7ac01e5ad7087e3\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"d0c90d89a8dc9819\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"73a49efd620b71a4\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"ae59b0f2fb6a18d0\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"710ffd792ce16487\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"cc6da16ac385ab00\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"756d5a48469196d3\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"892090346a1d6197\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"be189d69286f8634\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"42b0902ab42122ef\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"82951ac5b91c540a\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"d1c455f8c7ee7a8e\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"c4816073b2be6ad4\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"973c089116f70ca5\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"bf9e80cc0af30ef8\",\"/knowledge-medium/src/extensions/core.js\":\"228e4dd045da3b4b\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"676435575f4784d6\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"0b3c8f23501bafb1\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"c6b2a39225b6e31d\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"44723621a0c9fad6\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"4840da90947c617d\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"4871754bcdceb07e\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"41add02518aecbda\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"628e21c3d242647b\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"9d18cc330bbcc4c7\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"668d275d04f5c62d\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"671850bf71cf9764\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"0a61bf5f048476a2\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"c2fdf69f17a9421b\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"df9ce442c9f8ac44\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"e4eb96d3abf24574\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"4390695525875f7a\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"67983fec295e6bfc\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"d7e1c564d5e56797\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"2231b6c4c47646ea\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"ca895bb7a84ab6e3\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"a3909621bb68185a\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"bf8319eb5ba272cf\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"b53d743b0499611c\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"460967e696f34f24\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"b8d203b512a06ab5\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"22382f40de479d26\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"ee02ad50f59bf9f2\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"935d9b10b1955a28\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"4c27434bb3b8718d\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"dcf710eb72372432\",\"/knowledge-medium/src/facets/facet.js\":\"785a550e755a08de\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"3186d7f6f4c3f8a8\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"3f92f3d693b49c00\",\"/knowledge-medium/src/facets/togglable.js\":\"8285f8ea4af40dd3\",\"/knowledge-medium/src/facets/variantFacet.js\":\"7057e6ea4ec145ba\",\"/knowledge-medium/src/facets/verbFacet.js\":\"88b0f9944b81566a\",\"/knowledge-medium/src/hooks/block.js\":\"e495271fae06943d\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"94bb19e6cad7f0d2\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"810d5cc4ad0fbe21\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"510715481e868d4e\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"e3c0dfa5c718dec9\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"cd663658f86d1a05\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"d01d3b84df2d0ed9\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"1565026967b015ee\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"bda5f61ffc9cbf27\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"685352ce2f26fe47\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"e7fb9e3745b2e4a8\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"03a6c6dc2fae7994\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"3e2b8f06dcdd5307\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"3f8b461bcb2fa2d8\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"6d9631d724e484fd\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"a93859042e808d5d\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"8d7e3ddc4ad9e14c\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"5a5b11c2ec28761b\",\"/knowledge-medium/src/lib/utils.js\":\"a5646cc421e46e79\",\"/knowledge-medium/src/main.js\":\"2a55ddcae7cc1f62\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"0e916a1b98824f06\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"1529d010568c4a4e\",\"/knowledge-medium/src/markdown/context.js\":\"332c59172f22468b\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"747ab28cc913ff8e\",\"/knowledge-medium/src/markdown/extensions.js\":\"b61c4f72581e0052\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"84937abf4b6a5724\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"66b606058bb2a594\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"99ce7ecb25966c8a\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"a5bd63f816da1269\",\"/knowledge-medium/src/minimal-editor.js\":\"7af404722f748385\",\"/knowledge-medium/src/paste/armedCut.js\":\"96a265e36886a679\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"a4be8fec1c83753b\",\"/knowledge-medium/src/paste/clipboard.js\":\"84ea3231d84dbbb6\",\"/knowledge-medium/src/paste/decision.js\":\"8ddf3cc23ccd8f83\",\"/knowledge-medium/src/paste/operations.js\":\"65662a902eaf70a5\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"57168a33d6dd58af\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"7a80c20a9feb6b57\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"17fd907493c346f9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"0b122afa40588f20\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"8d0e7d060f5ba0b7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"6f2dab5a6c2dbfb1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"38e8bcfde5780be5\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"35adf3b7084850ab\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"c2bbfa8b9b8da3bc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"9df55b531185c44d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"338d3f4e19d26d73\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"86c40e7be9f47617\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"08bb63ad73c21e90\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"38811f609a5c8dca\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"88f9e0e65da0822c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"fb4be80fbbc5e4b0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"ec881f54e598f990\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"5f170926912f1486\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"24de584c7323855f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"79d0cb4ce079e1d0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"279e1043d61af240\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"ae981e94d17f70fd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"930b9d09b8319520\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"aecabbe7d51f7deb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"a75f4b7cd9642a15\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"dcc32ae43244aa93\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"42b9bd4e23edbe95\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"e772de41492513a8\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"03da7fc5986c40c5\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"022529f0b88ee626\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"8042ff77691e2321\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"2811b5e30e00850b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"45c50f00776c1d90\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"0d8063bf8b0dc6df\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"ff9df41ff3ae3ccb\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"0e499f4559b9ec5f\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"ebfbf96b77118204\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"8c4923045ebf41e9\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"2883e944f8091d9a\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"4e6a91811aaacaee\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"898a83012e64d18f\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"699d52a0cf569fe1\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"33592146d6252a87\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"5d006f28a6bcffa9\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"a9b60f08e1a3ce5f\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"597bd83dd2a29fc0\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"4a8a56f74a17509f\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"4d375afa632e954f\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"59b68278f0ad3f6c\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"cc9b966c2bca8584\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"6fa6dbf971e07c80\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"7a0f81dee8a278e9\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"3b36cf54252c4f39\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"47a478652a545424\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"f9067e277a67363d\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"95397d5008c7ebdb\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"b611b5d225334760\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"e4eac2f53f775507\",\"/knowledge-medium/src/plugins/alias/index.js\":\"4355f5f3cbeba744\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"e28f9ad39b78d5eb\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"ed0764d3e7eefa82\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"74ed42d1e6f9ee5e\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"32b707493a584d0f\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"5be22a3937b7a22a\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"f795cc4d428bb0ce\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"76ebc1ba7f605c26\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"583af8ee71b367de\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"f414229c40c8be86\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"e041e306b9376caf\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"d6c7a54d71092c94\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"48bd1ae7513855de\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"aa463e83b5bcedf7\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"bf469c1e9a778438\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"2815a18a41644b42\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"f0ea27759be469d7\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"a695562a5bb3f262\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"16fdadf48a104438\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"23d72dae159c1031\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"e0603677ebe44db5\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"b3feadd10bfb68cc\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"a331141680d4b9c9\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"6d1457ecbb339aae\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"d26254843318f2c1\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"e16883006d92a278\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"2835348eacdd80f5\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"1300547e661e4c7c\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"56285ef170358fed\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"242e6983a10775ee\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"92898392c217eccd\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"0e82238c7577ca28\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"d75563e06c5760f1\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"a373b4e300fc9941\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"805eae71a1413285\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"5c72edbaaefa47dc\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"3233ac741dccc890\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"a9af150b75424cd8\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"1272a8709acb307c\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"2cbfe52f57bf5e1a\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"cbb86a115d76152b\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"8814a90c79f2e320\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"64d54cbaffc11e48\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"ea3e6be8ab7cb548\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"125514ea238b100e\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"c697da2ac648589a\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"84c09b5bb8a4e8dd\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"dc05a2ba4c797dd0\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"039ae9c97886332d\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"8fef551747b0d5de\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"1e176db25ac3c87e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"1e4955517bef86e7\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"073c3784dd8b7a5e\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"459c60bd5a120cf4\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"9fbfd0159fce9819\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"c30c9e8a0bc83be5\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"595126f31cef8179\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"77833a75480bbf07\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"70f487f1d6756147\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"5927cbadbeba48a7\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"0c1d051d3b70b37c\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"a4c04ab90f925107\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"b7f51bf162aa4d0f\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"ee54eb98f0e2a07e\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"02f4a1f5e9276fd4\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"fa7a4a9ba98a6d4d\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"eb821f370752b5f0\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"9cfa3f59f93463b2\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"d3a6caa4dd9be182\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"92949f55fd7d7dbe\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"aacf5c2ce42f987c\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"fd98efbd56f0b7a7\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"dcc219ea821d4027\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"71c4ed6c9963f971\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"0965ffc29ed73b90\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"703b4b1602be006c\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"90c009dbc5c92b36\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"c591a77d11c0ae4a\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"2c334119831cfd30\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"8f359d543f171d75\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"0b5f8f84df597823\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"e27351626c3aacdf\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"3150d2cec9b453c1\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"e3d6c4c05b1f6f76\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"2e57d6b4461ef1a6\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"7499e12ef7bfc4f6\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"51bb5252bcff1abf\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"2cd7eecee71915e7\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"474ef19e6c363689\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"83601fbec6af31dd\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"a011a1f6fc2ba263\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"909e4b6fcdb58493\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"4a85a6f0305f79f6\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"4e3d0b491acae64e\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"1ffa7f1af0bb2004\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"48ac152bfe83b9c1\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"b1d5e33b0e561f33\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"bd34cd05b415aadc\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"1811d6980900350a\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"170e05fba3ad86c5\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"d79d1095b154046b\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"b0da1111834715d3\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"26b8419c7dabd494\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"50dd20fb3f8a433c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"5075a0e917435440\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"15261c49046e95c6\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"e431411e27b6d9d7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"c48c490ae2b9167b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"f9565a4c21f9ebe5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"8995d1c4ef14e271\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"d754f255a8b681ef\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"68ee91b408086f06\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"d50f946a5bd54436\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"6daa6a9ccbd04bd1\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"d44cdcf70b9c78d2\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"a27797f9723e37e8\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"db6e753de3c87585\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"c669e19a636a49a3\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"c595748c8d8a848b\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"65ca8b731c78f5b6\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"ac2832ec8e98352f\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"000de8b2a478b78e\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"b3afa8471b2e2774\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"0750a590d8456f79\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"459d11ff6ead548a\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"0db3aca24564a3e4\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"4c6f5f8fb09020b5\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"82bbe4d71cc3390a\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"4a4785220455d520\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"f24c0f3b7ab6b11c\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"ee9cdf063e352c14\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"f1f689b345cad89b\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"6f8e7e9236a9dc86\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"13b311d2cf38ef14\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"29a3654ddfdc63fd\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"c0fa7abaa5c3a0b8\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"7d5b623a228de7b0\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"c16f833b325bf4f3\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"d2df3d244c83a9db\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"544f8a23ac64a5de\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"f5d3e19acdbb99ef\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"e06142c463481092\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"a8504b1af382e91a\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"72d94e23b45c0953\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"83ff88ae3e71e024\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"6c023d2f77c6d6a8\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"eb82da74aa75c752\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"0d98e35490d1b039\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"d51023430a663cbe\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"77e0a53603c92477\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"019d0ccf48a04640\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"a19c93717e05b804\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"67c57973bf076765\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"e3b644c090d09a6d\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"c87591e81d320138\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"f808c61b3ace9281\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"a0d57e6cc289a8ad\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"3a6ee67768bc47e9\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"1d51389b9f4b3c4b\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"bf56a373ba07fc83\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"263502387e1b7d2b\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"9f5aeadb32119a7c\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"ab855bba8c30339c\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"6a4f2c4b187ce43b\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"a403f0247f865eec\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"690df968c5b62f6d\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"81b3e6a19f59e1a7\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"0206fd1f0d970ce1\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"5b406c133ca855e7\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"b8308322d00d5082\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"5a851e299afc9ff9\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"3cdd9505961290e4\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"17e4c19fcf6b6efc\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"eea8f9f0d4a2cc28\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"7557dac46b5edba5\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"48a43c5b1879064f\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"ac6fbd5173148f39\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"422fb23b389ea7d6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"a5673c0762a31eb8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a7ccc16913d5694a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"a8cb9e683dcbe3e4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"04b0b956cb03f5b3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"23dbe60de330dc94\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"1b4490bf51fa196d\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"4ed5674b4e22975a\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"d7a3df01c4c50d09\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"3425d038c4cb44f8\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"6837d5ba340f223c\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"2684e262271186c2\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"8c4b01343b6dcb17\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"a94d925947c5bd94\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"4865bbf57342aed2\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"34461f0efef64082\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"9991df078440b499\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"080c547cde165717\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"f201d5660aadb86b\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"d65bc553bfbcac2d\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"2f90256b6d52bc5f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"fe94b73b6bdc666f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"3da96662c96349a6\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"54b72d2cc20616d8\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"64b3681bb17f42dc\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"0171f440dca48546\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"616ed95286099dfe\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"fb93e4ffc9b790c8\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"8a54750c0ea17c77\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"4014ea0000bf2525\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"016d75564d0469d0\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"ae9d285f42c751d2\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"1dd0b4a792ae3ce4\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"654d022b33cd5356\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"956c44e5a052557c\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"e0981171fb9cd4cf\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"6ee1b0738b884b5f\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"b91a640f0e1420a4\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"e3d749d5bd2cf9f6\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"c5546ebfc9a5840f\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"a96ef71a879d8808\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"3556fee96a8163b3\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"a3189f97a4d26586\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"26e7f001bf1fc539\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"d5960c7b3293f43b\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"fcc103ec862d65f9\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"a2d030cd92b94d1d\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"52b348ddeed177fa\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"7be757c2ee55e12f\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"69138144565ed1c7\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"18ca287d4b2fabd8\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"0b321b5973266aa6\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"b46553f4b979c35d\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"dbeef693ff3da155\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"e55cf22c692023d7\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"5f21e51f9a592652\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"1df2dcdb8683e7ce\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"8ebf9b4b49372f6d\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"322538b1573c8062\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"9295c31f8c752669\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"e21874cea6d55215\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"81f80e782b257b3e\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"3a01e9f0da4d8a97\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"57d2fa8464a45481\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"313f3ded56afa89f\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"24ef78dd47b10178\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"c2498d95a70753e9\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"9a7cdcc0f76476f5\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"9c1d8a698044d1f9\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"3f21f5bd12f30f5a\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"b62e5ff1d285cc72\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"f248eab2289c0b2a\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"5897983f0fe53611\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"b594af9d63f4c834\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"5116cd2483d85027\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"3f681edbb4387e85\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"00ec200568547ee6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"909dbf2412b2ba34\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"8220b04716c52f74\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"4c53217253d5f67f\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"4a6994f0cfb107db\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"d000cff2561411bb\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"23e10186c98a6544\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"8d93e9fd7699fdff\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"b5fa9f4511b2c4ae\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"c29ee5c43bb7c2ac\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"7f1f9d25dd928e12\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"1830d485518d0e09\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"f0de21ac1e2490c6\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"a2725c2d96f6ca16\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"cf765d4ac2fc02c4\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"172df4ef80e36ff6\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"7ccd8a959c576ba7\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"ec0eae846e80582c\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"12c2a698bf9f3c90\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"354549ca82374f08\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"4e301a488d034cd0\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"1bdd87eef916bb99\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"597ea52358041e58\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"1bea228ee43334c7\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"304171bc299d2f74\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"442d09761a7be2bd\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"e51e5037c4479d72\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"295eef552868061b\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"34bf41d5ee878a18\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"c07c60c2d4895dec\",\"/knowledge-medium/src/plugins/geo/index.js\":\"495648103ac07428\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"dc057e937199413c\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"5ff651add5af15d8\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"e2e21293efb95459\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"d7aac5171339b30f\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"d4d450449f7439c6\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"156318c040a8fe5b\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"f3ac4ca4aa52e667\",\"/knowledge-medium/src/plugins/geo/query.js\":\"611ee09e45c1b85c\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"61ce5fd5e5ff11b0\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"589a3b350a399742\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"a1435ab2e77671a6\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ece20422434e94e2\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"2c10d8dd540093cc\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"59420eb223d1936e\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"c44da436cf323dc7\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"12878bb3d76b526a\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"3780a63e5f8d29aa\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"99a8cf8a17b012a3\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"87f523ae3c3764a1\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"364588db97249df6\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"a2dedf70a6fae9ea\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"e3ee9d464f1f9f27\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"311ccddd2981ffa7\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"bc6308daa47e4249\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"8c38871604b968d3\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"d69fb36759b51e14\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"1a06dbbed82d8bfe\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"6cd63e271e39f661\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"c1235d59874045f6\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"ebd20f29ae0d81c5\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"c80b01e98a21f162\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"2b3181fa944879f1\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"2ab65aa390317c28\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"defd60092349f0d6\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"072c8c038a209883\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"ed57f33c89a6e2e9\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"391d26b0a0524aaf\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"b9e7f13056d7c516\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"7ca705ae18f391a2\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"6a0d27fac7e35c00\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"dc0ae35bcc7f9c1b\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"267d8655b86ded4e\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"759bafe0c9a9cbda\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"52434ee330cda031\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"760a530d3c669858\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"62cc5009341d9468\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"ebf35e2aec3f8c3d\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"a960ef26aae89a4f\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"1b2801a6c21ce0c8\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"9e2dc4712d96144e\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"57508a74a3a0c540\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"90323cac96c16979\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"85c95b9aea292361\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"b4b34d0c29d195a4\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"dba6949fd2f962ca\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"9025ad5516a046b9\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"300308b2fb4ca0bc\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"2ebcf1c97d4bf991\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"adff7fa3909ab208\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"ce5414b0ebdb276b\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"6d8812e939239401\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"67c59961e1b0b854\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"8e8503121036c0b2\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"bb2f63838003b3e9\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"8177f8c6e6f7c897\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"b7f43794bc09065a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"1224d61f00096dcc\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"2d6eb67cbdd428eb\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"04935da9911b6ae2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"a9eb2ad67d63de48\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"1908b7ad17b219f6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"1055ff2626c8836b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"72e34e7da71cef19\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"4d69567cde2b4bef\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"701e3df5ccfff501\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b47dd4640f946446\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"f5f1770990d5f3e1\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"fc9c6942a20a1fd6\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"285b4a6470861526\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"7f7717ff22e8ce68\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"b8af77478a6bea40\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"eabac6ab92f0cbb6\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"ecb88a9f1a70e241\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"99f27816febced97\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"990eee09cf43778d\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"70ed908b1ce6bacd\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"d1b0870a424c51e4\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"ea9ae84360d7fe76\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"4bd9a7d4736ebf09\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"b6879615d20239d0\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"de327d280d9bb94c\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"0f999b520b7b8a44\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"49322a12d24652bb\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"26044d408f4d5d3c\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"29a362c98d97af3b\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"be03b7959be68e14\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"85784b8295efa4ba\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"d5dfa8c2beaffdaf\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"0610fad1b73d3f9a\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"456543a70e93731b\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"1779f3f38c5d807c\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"0b37fc6671360896\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"d63fe6d1abbb0b42\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"5a141250ea51ab9c\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"88c13b5a4b39bec7\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"56d24842d9517886\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"bf0a1ef82218086f\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"0f593ddfdfe14283\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"c25596640ea1a8fe\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"347b9f30a82f3729\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"02c3ecbd04ae8d2e\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"75f794f13c44e5b0\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"256cbcd43806e52f\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"18ee28ca939bb85c\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"8d48a4d66d88688d\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"b9020ec134f9a74d\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"0f235ab7eac1c791\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"d74739d79669f932\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"7473888194782194\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"efba23a42c2389a7\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"489a4fd39c510610\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"06447cc2fba39de2\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"8ac749fa29b993ec\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"a5d250968545ed16\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"6e2f7ee189c4b9f7\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"64f25e3d0f71aeee\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"bfbeb37c15606407\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"28c7105ea3a26987\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"382b0b93d051084a\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"be05462b4193568a\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"140e2d70c37259a9\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"d58212e34df1d9ec\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"47491bf777a3a19d\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"995067db225d009c\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"fe1852454bd7e340\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"b1b572522b62fc1b\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"8152ba4297c377e9\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"4e54a62713bd6b1b\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"2cc884b7aae8b907\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"f6c07e8bfa689551\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"b61eef85aaaeb235\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"b225b5a05dd90d25\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"5eee75ce884bf292\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"52f7704d8e776c6c\",\"/knowledge-medium/src/plugins/recents/index.js\":\"bb676a6a251d33a1\",\"/knowledge-medium/src/plugins/recents/target.js\":\"5215fde7a2040ded\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"fbe042ff204b8329\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"c6f2405923841918\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"4f632b6cbe09a3d3\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"f21ee02cd52177a9\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"26439cb8197c11e1\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"88840deec48b4282\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"77bea1e7c7be82d0\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"460fa2f467373a5b\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"8215cdffbd9b6e49\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"2f4816cb02991fe5\",\"/knowledge-medium/src/plugins/references/index.js\":\"a9d6f51033f715b4\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"2de8f930bd2fd1e8\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"b01367a6c1312235\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"db0dbdb3b3211927\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"be45e5af9882824e\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"e34ae9d080ad9367\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"f1da6d5ffb7bc84b\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"cb159d0442d30b16\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"64e21e60d15296ac\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"e7cab0ab24fb877b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"dba610c1ef9a8db1\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"79dc82e9c45b858f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"3f80e0b885a5c924\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"4a7d5e2624d15568\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"178c17b75cb62804\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"f3fd9577a9751684\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"d935a3ccce7daccc\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"3e882de1325ec1fc\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"c55458c6cf520408\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"c1d92ea96a0ab51f\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"c2c0fff5ea7382cd\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"fe946c5ecff1d610\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"efd7eb8421a3d488\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"d714a2e1e05a2b3d\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"6b083023fc387af5\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"ea099f3501c0d266\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"224fe47431639798\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"225caefb91738e03\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"4869cf5d587d62b1\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"60198c08295b5c0f\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"e3d2680a54ddc71a\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"e3e0984bf2d183cb\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"b4399e45dd0b626e\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"ca66a4498dc87793\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"b3f41759f8b3c8da\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"afa87c632a8f7189\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"e34b343725e55a6c\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"76d0ad71da8d442d\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"00920002a5362253\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"fa07814739fa45b0\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"3848429d31ed1a53\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"9d32607abb8d679b\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"7ef6921c52f10c85\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"442fe75ba9ed007f\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"6b541164768794f4\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"7a1cf214d69ce46c\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"ab8e37ad7020c7f3\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"b7ee363497d189b3\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"48d032349f165803\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"cbb837a4a1dd8496\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"d216d6bb48e1fa6f\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"2b2c8ce0f829bfbc\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"15d35238564ac40a\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"54e44ebd1ed881d8\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"4bf659ccbeb0a9ba\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"2dc8d2aeb92b149e\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"442fc7fad7645ba5\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"9c524a4cf6be1d3c\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"de4708d82c7f42d0\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"b375012997f89c52\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"7c53980ba3812044\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"e7a83fb643f02b80\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"f34da58b45b68b37\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"2e205e8a53cf4f95\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"3b6491d126f71426\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"1c7f9c2baf56063b\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"41930d645b2f69b8\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"777899e992ae991c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"7691ec98ec96d3b7\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"12075a3346b52170\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"d0f7f2b8d59dde1b\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"c5cc6168039e3b25\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"04be2fd1a03aed80\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"8c4343c3321f9cdf\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"ac150931d954d5df\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"9b5e0294d246a27e\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"c5d778117bc0d076\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"e3eadbbab7610ee4\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"f2b45267b7e7badb\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"7fc3c53e8cc85e29\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"9fe6f4fae463c449\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"0bbc7a8c2e21a721\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"96b886c15c0829db\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"2c84d2c10a7ae282\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"eeebd6c3b8885a2a\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"3af6e075a3e34cd2\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"69e978e0aa1a232a\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"096c69d1d2d9e57f\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"f74ceec3ca16ca5b\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"0e79dd6373f93114\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"26985a98d9ef1881\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"6a38516abe78e9db\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"0d9e532e6dd04797\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"280c0d969ae90dd4\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"a3751b99554113ed\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"3fa06d849c0da079\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"78ba5fb129deac9d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"c9087f262a12eb1e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"5976a15afe2bd817\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"5325539bddaa58ad\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"cae0e4ae7556674f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"0e3baf777af4678a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"8664f2e13047a8b2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ad1ec40339f85348\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"97b7b189bb76b3d4\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"56332a3d9455b5cd\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"842756be2c2c2a4c\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"6b48868bdc60d444\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"29d1a2234ad02b86\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"97f39d813feaafcb\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"8603d6b14b9881c5\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"3b840ac2bceb456e\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"a2a825c0318053f3\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"27328f86eaebc483\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"06544c2349b1b4bf\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"0f3a4af17d74e94f\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"5836897ddbe3127e\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"bf57d70c76ea6653\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"6359709fc1974c14\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"d87074277b40af05\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"97a07d86bd2341c6\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"9e9c516bcb1050e8\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"11fdfe901ebd1b4e\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"481c60f3b7e33b25\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"50f5d4eb13f65959\",\"/knowledge-medium/src/plugins/tables/index.js\":\"62e3544ae0ac3f38\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"bcf9daeb0f411619\",\"/knowledge-medium/src/plugins/tables/model.js\":\"ac83ce418878f243\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"be40898b9c3acdd1\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"fb1c2d42dd43e400\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"4e73754dc6d3eb0a\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"80fdb7f188e08cf8\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"17b3663954185019\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"920103dc1703820f\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"7d31a2bb36d389ac\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"71226ff54cdf799c\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"738be835393f5488\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"10d9bb92b29b2368\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"6210e224e9f1e20a\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"33cdead76f51d6bc\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"80004ced22766f1b\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"95ae4306742e8404\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"a297f0187acccfe8\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"9651b83812987a8e\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"c433b58f7e28f581\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"2a1c7bb964ea7fc6\",\"/knowledge-medium/src/plugins/todo/index.js\":\"399f1d22c3480954\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"e5a38fdce501cd15\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"4605ac7e6ff76288\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"22bd29830073fdc9\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"a8facfbc4cc123fa\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"4bb8ee493c416c3b\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"87c099e4fb7ef34d\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"9c99d496304060f2\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"7570516b61733278\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"7aec1930acaffe47\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"b6d7542ce544d893\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"1ebdcb5791dea906\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"4dcdaccc8e9eca23\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"e6c145e9b13b8052\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"81f740bf2931060e\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"1461e94ca6e74b07\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"90cc4be8c35982aa\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"d3d61e66f2ea300c\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"95769eea79ed1cb8\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"6063a9cb1058aead\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"e658db8d5f5592b6\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"64e58b8ea1eee821\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"47d93eee33da91cd\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"7edcc9accef811a7\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"0e59359f5a5ce912\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"ed171d8841b02181\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"26571edd655c0ce8\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"2cc57654add3f7ce\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"db18977d1913bcd5\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"84243e4eb4fb94b2\",\"/knowledge-medium/src/registerServiceWorker.js\":\"d6cc4f5c491780cc\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"b4fab959fb49baad\",\"/knowledge-medium/src/services/accountSession.js\":\"0f7c562775a76824\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"ec8b7a12ce50ae60\",\"/knowledge-medium/src/services/authStorage.js\":\"3e6b1a6b846c84e4\",\"/knowledge-medium/src/services/powersync.js\":\"94fb7fda60305709\",\"/knowledge-medium/src/services/supabase.js\":\"136baa2b45e0ed34\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"5594f385a4fae332\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"24997db10836c958\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"59a647e7d9a15f90\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"4acc65f650413afb\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"2b61f7df120b6a2d\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"bdae7f280e183a81\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"97efffe0b24632b9\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"3264b4117aad35d2\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"889af24d42f78b79\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"79c38feb5838d063\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"f964667fd25a06d6\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"cc3c47f2e94245ce\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"65014594b986e7cf\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"8accca657c22a997\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"5215fba22ede7d47\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"1c5f671424f4db62\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"1fa322ace7906042\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"b982a5ca353df20f\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"457ba67e8b92c338\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"fb8528ad2340ef77\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"fac3a76d080befeb\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"93d1823cea4a7de0\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"0872b8c4c9f5800d\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"19b401f13bd68d1a\",\"/knowledge-medium/src/shortcuts/types.js\":\"5545611fb9dbf39f\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"0ca8ab08f7ba7f42\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"f522498cf575aa0f\",\"/knowledge-medium/src/shortcuts/utils.js\":\"414713d2ff974db2\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"5461e646a72a2c6d\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"296d1beb3a149e4a\",\"/knowledge-medium/src/sync/byteTransform.js\":\"0c20628fb55c71a5\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"b353042ad3375fe1\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"954587f1266827be\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"74860c96272fa8bf\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"1ca630908312077a\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"8f9d15470b493960\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"76a4b067ca77c2c2\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"ee8a18e33ac856e9\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"1b0c1d43c6d2bfc3\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"a085d382ba294142\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"0152fd2efd5b3cde\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"8de3baad619cad06\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"4e5ad48d82e15d85\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"933f0e48d20e96c7\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"a53bd28eadeb112a\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"54e37d3a20d58d9a\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"74f76b9c274523c9\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"4f5414163c764745\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"3345c1579c50aa9a\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"81fd5110cf0babf5\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"3f424864a64c9332\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"86e56d86a304a7c9\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"91de21660135ea45\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"f3368bec655e5411\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"293b14d51dffac8c\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"fd8334f45cb0309b\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"2662bf3fc2f2cf54\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"3630cd83325604f1\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"949f90d36cd4a348\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"c92e07efe4569ef2\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"24bf29fcfbffc098\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"8da06ab2c92fd67d\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"ef44db0415a3dfe2\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"42ad1806b876503b\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"6ec4e6524a588191\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"645e69e35ef26ecc\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"39026e9f1fee90f1\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"4bf45282f744a5e0\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"8e66894e848e569d\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"38db068685d689cd\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"0f1cc4952f7fea86\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"1a68bf5317b4a01e\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"b0f69335f1303f19\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"8e32c923a74c4a57\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"b94b3b6eb7003de0\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"57eefa9a3ab82410\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"b969a5061378515a\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"01cfa6ac511d9d12\",\"/knowledge-medium/src/sync/transform.js\":\"34fff536e66bb68b\",\"/knowledge-medium/src/themeBootDefaults.js\":\"4f28240d79e9f129\",\"/knowledge-medium/src/types.js\":\"383cdb0cc66cad23\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"b6acd8109b55d3a4\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"eb26eb0ba338bf23\",\"/knowledge-medium/src/utils/array.js\":\"20559e426837101f\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"ce304d828939c187\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"5c01d6ae9375942e\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"5141cae3dbeb0fb2\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"8087580f055601c7\",\"/knowledge-medium/src/utils/callbackSet.js\":\"75d57451cc36ffa1\",\"/knowledge-medium/src/utils/clientId.js\":\"e62b2498c045c5b9\",\"/knowledge-medium/src/utils/codemirror.js\":\"ba665b10dbe487e0\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"4f0ec790c3765b1e\",\"/knowledge-medium/src/utils/copy.js\":\"52f87e0d13419a72\",\"/knowledge-medium/src/utils/crc32.js\":\"dbad89afbf9c5ef5\",\"/knowledge-medium/src/utils/dailyPage.js\":\"d515b8380c8371cc\",\"/knowledge-medium/src/utils/dbForensics.js\":\"e69ce531eb68ed45\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"e7cf8ff00638cdc9\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"1cc380dca105f0d0\",\"/knowledge-medium/src/utils/dialogs.js\":\"c17ddd158d66eabd\",\"/knowledge-medium/src/utils/dom.js\":\"164927e80d577e71\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"a8382e64ce779acd\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"34bcdbba4ad70116\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"a1e94894f852fd40\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"23e28e3e9aa6a65d\",\"/knowledge-medium/src/utils/flipSlide.js\":\"b2e541ae661517ee\",\"/knowledge-medium/src/utils/fnv1a.js\":\"3975c44cac6f84fb\",\"/knowledge-medium/src/utils/formatBytes.js\":\"cb8b2e7049235454\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"18f43e50ad8c2f5e\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"4d0e417f7420cf54\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"4772218d25dc238a\",\"/knowledge-medium/src/utils/importFile.js\":\"9bc116474f53f215\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"81d3b173ce98bf3c\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"bea14d244b6fc76e\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"081ea8db2577a45f\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"4f43e2a5c81e41cf\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"ab9d0a35ac4a110f\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"e5a0906dd43a62eb\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"e1d5e510cdedbbf3\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"8bf8849d87a2abf3\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"5aaace4564ede38d\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"406b21f2ff906fed\",\"/knowledge-medium/src/utils/markdownParser.js\":\"84cb77a0695e41d3\",\"/knowledge-medium/src/utils/memoize.js\":\"2b43e180e5dfb615\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"85ebea90add8b873\",\"/knowledge-medium/src/utils/nameList.js\":\"3f68e248c2291c9f\",\"/knowledge-medium/src/utils/navigation.js\":\"288f1514244e20b9\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"c8ed93da9e9a2194\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"12c4402f20357023\",\"/knowledge-medium/src/utils/panelClearance.js\":\"a4bc8f45f2012bfa\",\"/knowledge-medium/src/utils/panelHistory.js\":\"97ee2b4d6a558726\",\"/knowledge-medium/src/utils/panelLanes.js\":\"40d05a9a0a2e8b01\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"1f32960ea487448c\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"16222014e55df323\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"452537d7da667473\",\"/knowledge-medium/src/utils/platform.js\":\"2a9b03ff0cc9ea51\",\"/knowledge-medium/src/utils/pluralize.js\":\"833e343ae1655bcc\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"910a560ecea620f1\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"531d794ba71aec3f\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"03e6be028a2fce3e\",\"/knowledge-medium/src/utils/react.js\":\"49d90aee35c063ad\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"8170af0cdae72dea\",\"/knowledge-medium/src/utils/relativeDate.js\":\"83b0e24591fdf1ac\",\"/knowledge-medium/src/utils/relativeTime.js\":\"8f4ff3f5517b93ba\",\"/knowledge-medium/src/utils/renderScope.js\":\"4f4eff42b10c42de\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"468dd13645940236\",\"/knowledge-medium/src/utils/routing.js\":\"cf5852f55353f97b\",\"/knowledge-medium/src/utils/safeMode.js\":\"7dac2398bfb6e0fd\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"4384d09bde90e73c\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"eea04cdf94bd072b\",\"/knowledge-medium/src/utils/selection.js\":\"6ebc1ac711d77c9d\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"2193c3a9e3c08d28\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"a8ae0d2d40adf6e4\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"ff652cbe39a90d54\",\"/knowledge-medium/src/utils/state.js\":\"a01b9acd71272a6f\",\"/knowledge-medium/src/utils/string.js\":\"81420bfd2da95f1b\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"e16a249261e15bd1\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"22fa7c3d6de4925d\",\"/knowledge-medium/src/utils/toast.js\":\"21af2b166b086225\",\"/knowledge-medium/src/utils/toggleStore.js\":\"a7d7a143577e0a00\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"c08d470a2337babe\",\"/knowledge-medium/src/utils/userActivity.js\":\"a1eeb8e587e0ea97\",\"/knowledge-medium/src/utils/viewTransition.js\":\"0727656464a470af\",\"/knowledge-medium/src/utils/viewport.js\":\"d6a632593f8d5f48\",\"/knowledge-medium/src/utils/webLock.js\":\"17440b68681a5af5\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"31f589052edbfeb6\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"cd4e8effc23ef59a\",\"/knowledge-medium/src/utils/zipArchive.js\":\"b5425dfeef485ec6\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"a38daa9fd7d3b5fa\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"51aba157575147c1\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"2320fe695f5c10aa\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"85b7faac8aa779fc\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"261f1e96d3aa85e8\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"c0416613a112db8c\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"460bbb15906a5d89\",\"/knowledge-medium/src/vendor/react-dom.js\":\"335705db35567d43\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"de622c198bd70d23\",\"/knowledge-medium/src/vendor/react.js\":\"9042ba74a51f16eb\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

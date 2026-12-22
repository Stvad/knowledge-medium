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
		buildId: "d561d99da708-fa8af131",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"01b9dbd504814090\",\"/knowledge-medium/index.html\":\"01b9dbd504814090\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DF7pLDQn.js\":\"756c0fb650c5ce02\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"e0110d5a36839085\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-B2ggGbwH.js\":\"94b9e344aa582ff1\",\"/knowledge-medium/chunks/FacadeVFS-ClB_OaVT.js\":\"9fda544d537cc1e8\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-D7AB6m1v.js\":\"b09d87088752d3ea\",\"/knowledge-medium/chunks/MemoryVFS--eAMQBN6.js\":\"90a9d3b556f88850\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-EYhbwpDF.js\":\"5c448575251e0745\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CnTHjtnj.js\":\"0a5ead6891c8023c\",\"/knowledge-medium/chunks/Preview-D9_CB0HX.js\":\"7bf5a4f3eb720d27\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BQK9Mpeh.js\":\"b3671261f256bd8c\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-Ca9X3SP5.js\":\"62025ef944df6b0b\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-DYq4o4yz.js\":\"ec12f7e69b8de170\",\"/knowledge-medium/chunks/freezeExtensionImports-W0zjyNYh.js\":\"ab21084bddcd0534\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BAXhipCJ.js\":\"77ecf5fef88e3d3c\",\"/knowledge-medium/chunks/react-BB3QG22H.js\":\"d0d61eacd9e201e0\",\"/knowledge-medium/chunks/react-BSCrzzOh.js\":\"5c62f7d1a86afea2\",\"/knowledge-medium/chunks/react-DCisxibj.js\":\"9da2f7456f168e17\",\"/knowledge-medium/chunks/react-DMPVgCMY.js\":\"5c0129b2885b65ec\",\"/knowledge-medium/chunks/react-DMpXRWgX.js\":\"5feab859c63fafa7\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BqUxa59S.js\":\"d2cfad9306ba8ed5\",\"/knowledge-medium/chunks/react-dom-server.browser.production-D_kxIAIo.js\":\"0f2ab486af55ada0\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DL6uVO8S.js\":\"ed2c27d4f3ad22ff\",\"/knowledge-medium/chunks/react-fgJDzyDg.js\":\"914a550a2c782b3f\",\"/knowledge-medium/chunks/react-jgbf2XTT.js\":\"743d0c91c520839e\",\"/knowledge-medium/chunks/server.browser-rNeQXzSd.js\":\"2c22c8dc5f94f9a7\",\"/knowledge-medium/chunks/textarea-C_IacA8V.js\":\"35f5f308259e280f\",\"/knowledge-medium/chunks/ui-DLRm3Db2.js\":\"f9519a01c04b44cc\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"9f2f0d2575053682\",\"/knowledge-medium/src/appUpdate.js\":\"c92dac926f6e4479\",\"/knowledge-medium/src/appVersion.js\":\"334be7b35f87dda4\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"43e09f220ee48361\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"2d47a724ecbb1c98\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"e0209bc6616dff45\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"6d4d133f1380108c\",\"/knowledge-medium/src/components/BlockComponent.js\":\"642c70be7239e432\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"aafcb7a3cb36cd10\",\"/knowledge-medium/src/components/BlockEditor.js\":\"7e6640917913edfb\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"df9a5a908a85c95d\",\"/knowledge-medium/src/components/BlockProperties.js\":\"7465d199ddb6ea57\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"316e660b475160c2\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"6edb57e8eec45650\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"26ca51951f92b4c6\",\"/knowledge-medium/src/components/DividerHandle.js\":\"bc6cb1bd61251746\",\"/knowledge-medium/src/components/DraftEditor.js\":\"350f025c4852e535\",\"/knowledge-medium/src/components/GutterPill.js\":\"b10a93880df7bd16\",\"/knowledge-medium/src/components/Header.js\":\"8cbbfe88bf64cf18\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"ed551329675d4218\",\"/knowledge-medium/src/components/Login.js\":\"96e8db87da49e1bd\",\"/knowledge-medium/src/components/SourceReview.js\":\"939edadd6b97fc37\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"b5484a0d2c63731a\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"4b87049d625d0075\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"cabed58e7ae9a44c\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"6d03c695e74bd66a\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"468c9e9883d1cae2\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"267b88bd620301d4\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"501b26aebf1aac54\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"83740f618409b419\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"f26fa0409679d837\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"b71622544b735c64\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"e0300d0276867937\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"d6366da66bd4c290\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"5a3493d24a693ec5\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"86a2d8759c9a7dc6\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"02c4315d299e0fd2\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"741626e42a4903d3\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"f7822859bcb09fe3\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"577acef0ed247630\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"a797d49a78b09dfb\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"1ff8baa65f333e63\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"b94918bb29cd7384\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"fb6d2192c9d7c15b\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"277f93b5867ab734\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"3107879c517b77ea\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"e912b3dd94469299\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"f553d3fc655d8887\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"35e92041bbde238f\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"4cf43e708f26ae62\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"6c94d189e2760a7a\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"08c6c030033c865b\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"907e1ec395ea3ee7\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"759fd23586c513c6\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"9591d56937c48e91\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"da88f7897090f550\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"fd57aafd319ad751\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"193a14cada3bf94f\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"a7323e3f5c778448\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"a55a18f3280e498a\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"192893e634f63fac\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"978d6463456f2462\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"d795ba4aa691d248\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"c0f6d2c011b0f705\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"739e3b0fad7f1d90\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"6899b007c2ec149a\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"e0df77cffff66d06\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"4c25c0c3259f1892\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"9df6c6741a2c0cc0\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"389070e1c94578a7\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"cccef12ffe0f795f\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"6a1707b315b8fda4\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4d9e9418bb9ca747\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"c9272bc728e8bd46\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"298ba170d4630e86\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"a37afa09fbd20fbe\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"44f665041ffb39b7\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"71c85529b0398bb6\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"4c1eeff02762f06e\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"c4528d425b892aab\",\"/knowledge-medium/src/components/ui/button.js\":\"cae170a6a7cdb276\",\"/knowledge-medium/src/components/ui/card.js\":\"6f0b8751882d2e43\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"77805b5b5372dd32\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"fb96c5132f6326df\",\"/knowledge-medium/src/components/ui/command.js\":\"87b91952e6aca75e\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"e8e1736098fba116\",\"/knowledge-medium/src/components/ui/dialog.js\":\"4f118deb64ab7e5a\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"9086c962f6321ef7\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"addf81221dee004d\",\"/knowledge-medium/src/components/ui/index.js\":\"c335bc803a7afce6\",\"/knowledge-medium/src/components/ui/input.js\":\"2a6d709a81f05536\",\"/knowledge-medium/src/components/ui/kbd.js\":\"0944c005064c3663\",\"/knowledge-medium/src/components/ui/label.js\":\"6a8aef86b4a544e2\",\"/knowledge-medium/src/components/ui/textarea.js\":\"19ee7cda2e29781f\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"3f18f5003ea94e1d\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"ed89c84194061a10\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"796f9a25a326f9c6\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"768fab8a5751cf49\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"c15cfa5c6fd6a89b\",\"/knowledge-medium/src/components/util/error.js\":\"06fedf814a5b3b44\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"3a4d8b802722407f\",\"/knowledge-medium/src/components/util/suspense.js\":\"5c1fec6f2bd94912\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"d0710c7197b92477\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"d2db54c4c2f99bf2\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"83edc60b259ae053\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"a1dd4b40789e4609\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"95863ed74b34b972\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"846e427f1e9b0ca1\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"3f9ca5abe2a1a0c9\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"f704888ce418d4a0\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"3604d29e1b2524d1\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"db167bd32adfcfd0\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"32da011408588ae4\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"3b3e6b6030e53ec5\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"bcf644aaa062c385\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"34ade6504b180fb6\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"0ccbf6185d80eceb\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"98b4ffe1405f4c16\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"0055b47995b83f9d\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"27a7ec85e2a0f6b2\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"8d2b028c99012e77\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"4a23d5b9f10b1775\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"1168db57208d4db2\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"188228a9d881a508\",\"/knowledge-medium/src/context/block.js\":\"53a603d6858bdb7e\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"724ad9a501fe1551\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"69f842b0531b2a2d\",\"/knowledge-medium/src/context/repo.js\":\"3a4ec8b886dd937d\",\"/knowledge-medium/src/data/aliasClaim.js\":\"f9a295e89cfd568e\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"f32eea8c319db9ad\",\"/knowledge-medium/src/data/api/blockData.js\":\"41b88b917d6f5a7d\",\"/knowledge-medium/src/data/api/blockType.js\":\"722b94694d76102e\",\"/knowledge-medium/src/data/api/changeScope.js\":\"c2546cd673af26bf\",\"/knowledge-medium/src/data/api/codecs.js\":\"0f3387fcae03f980\",\"/knowledge-medium/src/data/api/derivedData.js\":\"cbf3738c2532357e\",\"/knowledge-medium/src/data/api/errors.js\":\"1c738fbe934dabfe\",\"/knowledge-medium/src/data/api/events.js\":\"d42295e6005f7708\",\"/knowledge-medium/src/data/api/handle.js\":\"19e40c29616c41f8\",\"/knowledge-medium/src/data/api/index.js\":\"9a1cb40996196edf\",\"/knowledge-medium/src/data/api/mutator.js\":\"c1475855df11a4ef\",\"/knowledge-medium/src/data/api/processor.js\":\"ed07f2103f48b018\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"7f8cab4763b8291d\",\"/knowledge-medium/src/data/api/query.js\":\"80addee554eba61e\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"2e78c7194902b90e\",\"/knowledge-medium/src/data/api/schema.js\":\"19e40c29616c41f8\",\"/knowledge-medium/src/data/api/tx.js\":\"19e40c29616c41f8\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"fa42466bab48e2d0\",\"/knowledge-medium/src/data/api/user.js\":\"966f42440f3ea03f\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"e449597b1045bb55\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"d9e4ebb79d5ce6f6\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"0b5d77e4b8360f77\",\"/knowledge-medium/src/data/block.js\":\"109b64d751a45724\",\"/knowledge-medium/src/data/blockCache.js\":\"6aaaa8e5c13a2f9e\",\"/knowledge-medium/src/data/blockId.js\":\"bbb1759f8fa8223e\",\"/knowledge-medium/src/data/blockLiveness.js\":\"39aad889ecf448a6\",\"/knowledge-medium/src/data/blockMerge.js\":\"f3284765bc38d6c9\",\"/knowledge-medium/src/data/blockSchema.js\":\"d2ab5a94a9490458\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"cb17a1c2105fcd6b\",\"/knowledge-medium/src/data/blockTypes.js\":\"18bde45e8e51ad75\",\"/knowledge-medium/src/data/childrenView.js\":\"38550fe9369468b1\",\"/knowledge-medium/src/data/clientContext.js\":\"cb583e1ada7adee5\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"ed87e19381730ed6\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"fbabf258ddf87671\",\"/knowledge-medium/src/data/derivedIds.js\":\"e1674ff8b8bcc6cc\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"98d1cb45bda4b9e3\",\"/knowledge-medium/src/data/facetBridge.js\":\"673d2e21463a1f49\",\"/knowledge-medium/src/data/facets.js\":\"e54a26844440e5df\",\"/knowledge-medium/src/data/globalState.js\":\"f30590262624edba\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"7957bef6750ab0ca\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"cb10f3b402650d76\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"e94900afa32f5ebf\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"6065bf5d4c93636d\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"a355fde3946892c0\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"9d40fcf2ca5dc8cd\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"b0f9927a7e995305\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"e92c5525bd22c865\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"8657530f111739f3\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"144148840f090909\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"5170b127a04cca6c\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"cc66d16b596c6eb7\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"1214604c375c1262\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"2c633e0a0c89ba96\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"1eb2a09a2a688140\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"33b7b162591bfe99\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"777390bdeed667ce\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"46b25e9f21f47dcc\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"f47ffa2384df56f2\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"539576803d8c8957\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"502262ee854ed31b\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"0aa3a8d5d2dbe411\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"602d7dae57d4bde8\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"8c511a8e0b010316\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"4a59bfd48f625060\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"91522f72c5589830\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"1274e54b05bb2bf8\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"43369fa7316212fc\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"8064fa6274c64a59\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"3ccb0f7f33378686\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"93d4ad430f172179\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"920d4b38739e4964\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"0b60fe3e8aa430c8\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"ea1c7336c4375afb\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"60816d40d96a7db5\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"367a5b058d730c5a\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"10a44e6fea9e8734\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"c8dca027967b0bca\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"6fad21e9633df4ec\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"dfcc8448251cbd43\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"e7b0074f57878e75\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"61fd25bf13e5f014\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"05697ed4f8a79bb8\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"ad3c108c40931a1b\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"5e896546f226edb3\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"f2cd6b9bfad2f90a\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"b6be3515fc5b6b58\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"ff6da758d6f70af8\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"9461a0519b0f082b\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"4d8cd46e730f33fb\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"688a79e0308d617c\",\"/knowledge-medium/src/data/invalidation.js\":\"bcaa43650b3456cc\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"f4e6cf11ef32c008\",\"/knowledge-medium/src/data/kernelPage.js\":\"9d23905c6264157e\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"a27d91eca6c21c86\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"9dda06940c2ea4ca\",\"/knowledge-medium/src/data/localDbStorage.js\":\"543267fa8f0e4266\",\"/knowledge-medium/src/data/localDbVfs.js\":\"46c804e5c26444a5\",\"/knowledge-medium/src/data/localSchema.js\":\"2b6ec3b4da993eb1\",\"/knowledge-medium/src/data/maintenance.js\":\"ddd311b75b7017bb\",\"/knowledge-medium/src/data/mergeProperties.js\":\"d9fde37b773207ad\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"9ef60c8a0ce588fc\",\"/knowledge-medium/src/data/migrationsPage.js\":\"39421ca714fa60eb\",\"/knowledge-medium/src/data/mutators.js\":\"07f87ede65f6ba69\",\"/knowledge-medium/src/data/orderKey.js\":\"268a87d3e1023fdf\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"6ba0958ff59a976d\",\"/knowledge-medium/src/data/outlineSurface.js\":\"3cf50eaaabda71ed\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"8d94f1f7d62c6d9e\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"1e094f9cc2f3cce9\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"df226064347db2bc\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"9573ea62cf5944b7\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"bf493741fef4484b\",\"/knowledge-medium/src/data/properties.js\":\"2c530de008f8b3de\",\"/knowledge-medium/src/data/propertiesPage.js\":\"23798b3f22536b21\",\"/knowledge-medium/src/data/propertyChildren.js\":\"2cd38de1482a0b19\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"e92602969a0ef7ac\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"e0a8b2595ba38d76\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"443f9124ae230c75\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"2a16a91be7b38d5b\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"8dc2fd1dab0a6c2a\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"59ab1ce781a22310\",\"/knowledge-medium/src/data/propertySeeds.js\":\"d552a591f56b9827\",\"/knowledge-medium/src/data/recentsPage.js\":\"398a8d48e96e3737\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"fcb52a65b2bb44b3\",\"/knowledge-medium/src/data/referenceBlock.js\":\"508417b524343020\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"00b753ae830842e1\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"59a5577af91e021c\",\"/knowledge-medium/src/data/repo.js\":\"fc7c1ba2c87da70b\",\"/knowledge-medium/src/data/repoProvider.js\":\"760bce1552a187fd\",\"/knowledge-medium/src/data/rowProperty.js\":\"549669e71ca292ca\",\"/knowledge-medium/src/data/searchFilter.js\":\"5c785dbb70e7bd98\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"f69c5ecf4c5a11fb\",\"/knowledge-medium/src/data/stateBlocks.js\":\"a73eadefa90279ed\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"a6497032b1dc91cb\",\"/knowledge-medium/src/data/structuralInsert.js\":\"a49669e5ab81247d\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"d3d9d17d925e2af3\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"60fdc4fa73872d3b\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"dfd3e8e4add3b39f\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"643d2e8510213ea8\",\"/knowledge-medium/src/data/targets.js\":\"a1aed3b39277634d\",\"/knowledge-medium/src/data/typeColors.js\":\"2cdf68b687314021\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"30cb853fd7025602\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"947e0cf388e4f305\",\"/knowledge-medium/src/data/typeExtraction.js\":\"c9afa98fa99facb8\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"249d873ea3dac89f\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"0dd133e6d56b0822\",\"/knowledge-medium/src/data/typeSeeds.js\":\"1061840425bece14\",\"/knowledge-medium/src/data/typeTagger.js\":\"ae25ce1fa61bfc40\",\"/knowledge-medium/src/data/typedRecords.js\":\"5c5eee2a51b85e51\",\"/knowledge-medium/src/data/typesPage.js\":\"d1351324e2b8cc7e\",\"/knowledge-medium/src/data/userPrefs.js\":\"129c1067878d9ed2\",\"/knowledge-medium/src/data/userSchemasService.js\":\"5ee33e6fa117e74d\",\"/knowledge-medium/src/data/userTypesService.js\":\"923257ead9088149\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"d5e6a4d319f1a675\",\"/knowledge-medium/src/data/visibleChildren.js\":\"0a6d955a7e33d2a9\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"f8e3fe21a406c5ed\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"2109516060a1f8bb\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"40e081476d97cc58\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"578d22674f7c5a95\",\"/knowledge-medium/src/data/workspaces.js\":\"82ddaf43e573a73a\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"a3ee244a1d1ff9c3\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"9a4572076b700c3d\",\"/knowledge-medium/src/editor/atTrigger.js\":\"e9dcc2b2e81f813d\",\"/knowledge-medium/src/editor/autocomplete.js\":\"e14f51e39f0feb4b\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"87b07f2ebcffff91\",\"/knowledge-medium/src/editor/contentFlush.js\":\"5acf0665aba4cac4\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"76c0f105fc7fe56c\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"ffb3093b1731d4c3\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"ece0c5340f95332f\",\"/knowledge-medium/src/editor/insertImage.js\":\"291bdeae9c9b1718\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"987a531c37101056\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"aee41dc8e78fcf73\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"0b3b28567f2f1404\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"14adffbb9a6da6fd\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"f5192d58ec0026dd\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"f46e5644731b1b09\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"a83068324e22c7b2\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"6f8c7fbdfa2b3e5d\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"98e45ad1c0d62c66\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"30a7843a4cde2436\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"0779cb26fc46407c\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"c010b5b61620e764\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"0975076b0bd8b7e9\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"b29c2d3180f21b8b\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"41e2c45a420d0463\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"4ed3cecd9c591708\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"e71bfb1830e309a3\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"e67b955edd6da31f\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"2557c6993e260d0a\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"b573debbb1d05c9d\",\"/knowledge-medium/src/extensions/core.js\":\"d86b5c3455e7cf64\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"5581ee5dd4940901\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"1581cabc6cbb5dfb\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"b85e36c5dcced297\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"4f2a743c8e92aa26\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"02bf826431697e0b\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"843996e814b29ef2\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"c84c5e101f58b7b0\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"899343b61b80519d\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"5992acac2a854922\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"d06519beb45609e7\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"50888cc7273f0abf\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"8b1ef1c8a4fe5616\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"c34b2cbd8498ea8d\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"8e79759c77d71c5e\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"65c4d1b5311c2149\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"365199dd612a1708\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"426abc158b5717eb\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"a673944867e50fdb\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"52cd492e0a2f42ca\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"07a70aa84fbe0421\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"228c6a26029bbc9f\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"88d0cf6731741a79\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"f9404a805e9e9021\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"a633d49090b5fa87\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"67d5f1879d5db31e\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"5be686de4f5e69f5\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"de61cccd0fa9c464\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"94b047cc202d09f5\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"93d4793350e55cff\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"59f62f9eea18e69d\",\"/knowledge-medium/src/facets/facet.js\":\"faf047ac2ca9fde2\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"6ea6fd2afc1a31e0\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"29c9308d0cc36359\",\"/knowledge-medium/src/facets/togglable.js\":\"fcf76eddc90f49d8\",\"/knowledge-medium/src/facets/variantFacet.js\":\"8784faf612910ca9\",\"/knowledge-medium/src/facets/verbFacet.js\":\"26e75c020d0d8d75\",\"/knowledge-medium/src/hooks/block.js\":\"f4eb4ee3603f4353\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"3cde46c4c2c7fee9\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"948181b01f63af7b\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"a635d1acfb1277c8\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"b5445ebc028dda90\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"aa88dec2b31e39a6\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"1cb64663f1927161\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"df32b9e93b0d2ebe\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"85b51939af4a2574\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"76c98e3783b8e169\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"2157066784fc076e\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"d89457e1eced95f8\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"4b9a110406b18e13\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"8ddc34be1a46cb56\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"831cd8635f2bbe37\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"45758e2c662ba382\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"4f93082191e84b1c\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"545914e47881691d\",\"/knowledge-medium/src/lib/utils.js\":\"37375874140a39cb\",\"/knowledge-medium/src/main.js\":\"be9caa6e545729db\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"3c6e205d3a29dd59\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"d59f263e06132caf\",\"/knowledge-medium/src/markdown/context.js\":\"156aa3aa0e60555a\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"8dc7e16bcb1c28e0\",\"/knowledge-medium/src/markdown/extensions.js\":\"7e64311edf7189e6\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"842261d46837a054\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"4dc633c51c24ba59\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"ec3e30ef31c8748f\",\"/knowledge-medium/src/minimal-editor.js\":\"940b403deb80ca67\",\"/knowledge-medium/src/paste/armedCut.js\":\"bf5b22d4272edf6a\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"13434c3e696d6a93\",\"/knowledge-medium/src/paste/clipboard.js\":\"11b93d9ed645d255\",\"/knowledge-medium/src/paste/decision.js\":\"a0f8918704110f4e\",\"/knowledge-medium/src/paste/operations.js\":\"39938516a9b8f2ec\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"83115d1c4d88f2da\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"2054af199ef451b1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"992307da93b9cb63\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"a2c9410b445c954f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"fd834fd59ea0c1b7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"399eba572172cad4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"cec6ad090515fe4c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"075aa0365a7bbc4f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"24668c7e8f86d096\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"a3c78002dabdcdc0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e8eb2fc5d3f536b2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"7b0cbc3f8dcf2f99\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"ac75733cf003248e\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"81457eb98be06ea2\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"92889b1ff7528d04\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9273721cd389e072\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"2cb3555e696b4b9f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"c7abfd27d09892b0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"edfea9644db94cf8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"86b3226cd5e1c667\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"6356d6f151f88f5d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"f1844b5e0a2abebe\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"2e15d6bf5636f163\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"aabf405aed6f7f9f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"d45b75f277f0bc52\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"8a1c1b655fce1419\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"98dea8bad9aa1712\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"6c630ff6732cf4ab\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"ce3d20c0052b05cc\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"f65321c3c27389b2\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"86a91ccefbe56909\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"c60416b5b7e1c8da\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"2d552b170655c756\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"701597df233f7eb2\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"bf67e16ec03721db\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"03ae49c09ebd032f\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"fb82ecc9ab0bc3fa\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"d385b76f5f916de4\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"ba5ee4405afd6502\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"246a535a9a580fec\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"675a120e75db02f4\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"121c049520e41d23\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"32f000a4abb73041\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"6921061577f77f0a\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"cfcc10354bf8bcae\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"456bab4dc822fc45\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"0735dc1d9a29a062\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"f491832e2ae5d781\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"f998026d3f7c2f33\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"8649464d78d62eb0\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"88fb15ba205f4579\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"4744f1ae6a79515a\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"79c2e21514d884e7\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"d3ba509ec7622fbd\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"5f7ee5622f9c752c\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"48860992f9cb7962\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"ff066e49b4c93cc8\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"ede60f19178d8505\",\"/knowledge-medium/src/plugins/alias/index.js\":\"39826e4562005df0\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"d6dc2e01aa6146b5\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"8e497275c795bde4\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"990533c1a0d95c0c\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"8b9028edd2a8e53a\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"ebfa4a827bf50882\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"615b7fca0edbbd3a\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"9d3bf2fe5e0f0f33\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"63ddc9384feecf59\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"0e917f6a837be95d\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"05c939e5c2a1798a\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"f1e18f5bba175067\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"1bf0b19416a33759\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"ca3fa0ed11041a7e\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"f0446744317b5be6\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"4567839a0d8ce519\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"ad4b691c178ffa69\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"38fca4ed7e6e9ac1\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"4a3faad390cdeef4\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"394fca9af9d61e49\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"f74e3e69ff366a6d\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"6da8b1664f6344f9\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"ef0ff24fea02586e\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"59e95eae21bc3dd6\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"e6ae376a76e960f6\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"a165c9c3457ed10f\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"85d3b1f0994905bb\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"a0635e931841fc4a\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"d57b9082e614544a\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"68bab3de1e82f813\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"091743574c84848c\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"17fc4a08f39a8797\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"09aa87087fb6cb8b\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"b047b25d4e8f245e\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"a60b2f3787ca685d\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"2128a200ff7659a7\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"2ec1fa3f768c9c85\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"aa996043ad39bb0d\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"f40d2403844d73fb\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"43ca487e6da633e6\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"bb00a2a5dcb59661\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"2f6f1ce05e8beb98\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"939c389fbaf37626\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"45d8c3c72e434104\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"a9696de4b81fecce\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"efd54ef81acbe92d\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"a58ffffc50a40662\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"a70c715800dbf3c1\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"d91932c7c760ce0e\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"527a04ca63683685\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"cbd2bf242da6293c\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"58b531453fd6c400\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"78c9b2043daac74b\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"497f66aecce4eff6\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"3ef08f795f5d799f\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"36de26a7a9ee1740\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"6110c46e216706e3\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"f2c1b5226b2f8999\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"e01fea94bdfc9485\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"2becc9f7d353848e\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"3b665b91505e6dbc\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"3c862a3448eb72b8\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"0f1e1ba8ae4bcc61\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"c4bb14f4f8781c9d\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"1d2dc0fd99d6ce84\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"c55f7f1b4b35b4de\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"f86a5481f3257257\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"50d9a750573c0570\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"ac6c1c50dac1489c\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"c5829f8eb6be4173\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"0b8f5665a09bec32\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"9b248d11714fadcd\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"f85111b3f24eec00\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"ff5ef67157608630\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"091f0c03f95be8b3\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"b4afe207df6ef322\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"4a78f60e464e9eea\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"d0d6fbcd7b8ae97d\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"2c03a1e34b80e01c\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"25066a7ace33edb1\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"d0180443a83ab3ef\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"b1ec80172451b998\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"b87f6e0fe081ad3d\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"ba4e4d16e89e586f\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"428b79fb9951f9b3\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"9964a702506b35e6\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"baa482ff6e670bb0\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"642a0d2a22f2c9fd\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"21458d5dac110cfa\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"895e7831e0d99a27\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"cca917abc04ab281\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"d49c23c03137b248\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"8a43b38d9c08baa7\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"02732097bd12011e\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"456a3aa62dbd6d82\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"510c379f9648a5d9\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"f646e5f1fbee0b8d\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"f61d5fc40f985fd5\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"69bf28a255328cba\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"bcdb761dfdeba491\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"0379edd409a94452\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"211e87063816a65f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"506f78aa473f6a3c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"efcf09e114b9de7e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"09f49146e706f969\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"343f126f5f7559cf\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"c150a941644fb20d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"314282622f6c66a0\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"ee02b9d25e5b67e6\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"6666627e1394f374\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"04b490d74ef85039\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"f774410c2311142c\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"67b4adc4e18a2a2e\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"38eaf99837267b85\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"7a86092cfadb194e\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"ac7eecbe245002e0\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"3f3268d8657bb693\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"cbf12ec1a1ce6d27\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"0792c5aceab8c25b\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"bd6b1e85b4c22f01\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"9d8c630d13da0ccd\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"12cc01dd702be5d6\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"129dc757409b6c55\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"ea4b592440446ccb\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"f51acff4bfc6aa6a\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"d57203f5c219f0fc\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"5c6addd40e7da8a3\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"e7cef7ca318e4412\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"973cb7c9a9a671e6\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"c84f8b3f37a6f7e9\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"07540d04982c05f1\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"86565f131e9d95fc\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"3c267e36f988bc6a\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"847bf2881a55b5fc\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"75a2acd2c941de76\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"724142423c100676\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"41e2a0a86c4710a6\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"a33ccf1e18409d6a\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"75df43fa9148f140\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"62c157a16114df18\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"efaf38ed9dc2c212\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"b5eb38f978de4687\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"76598bd7d55f5afe\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"be298d4fa4432661\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"859acb7b7653c3ef\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"9e9feb367b79cd3d\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"c4136ff6af2649b8\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"7b91d992cd4efd30\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"afbf2433d17289a6\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"6c9b23fc5da68a82\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"432a88f957b8e022\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"d7407ea547c8ae8c\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"ad98f3cac41bbd0e\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"8c9173f513dc6acf\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"5acf148f7a68c27c\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"a73b07f304cfc192\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"7ea2a80173c23b52\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"21f1d9a1ecafb5a4\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"ad11e502b9d981ae\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"ba658179a6576757\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"11f772f239cde5f1\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"75f8fde9f75f65dc\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"65a28c0a40b9a7b5\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"88c8113a084f5f1e\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"798d3d8341ab9195\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"86361740942fa161\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"d8098f75b392387f\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"47c30168b40d9e4a\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"660d8196e956df1e\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"d38d941d3ac16c2d\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"515e3ca49d1d5364\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"927c6e1075531998\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"256ec15548839046\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"36e5baded2529a04\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"d68dd47948ecc410\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"68a00a05a5b755f3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"2140034b264e174b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"141ba0eef6af648b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"e0ebd8c9cd6c0c83\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"bc2024e7535f0688\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"f3e329a79ab8cd2a\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"50f2d59ad79711b9\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"d50aa333e16b06ef\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"2bb0e577c8a2d583\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"63e270ab34459222\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"6db11d58e9394f45\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"e8355912757bbd0f\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c1ea2047d4e282f2\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"51d6fa5359d1affa\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"bc8f6f7b68480d86\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"036821e45308d2e9\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"ea2bd3d89a78ac4c\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"0e9fe5e15448b78a\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"bd6c4c6645036036\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"7d839d42b5dca5c9\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"7db39530fc0f0003\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"1de861c7fb2ae5af\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"1f187324d877040e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"23e78423ba814059\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a2a49315cba7b2f8\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"f001ed24cea90e4d\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"7fb6f3e4c714fd67\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"e4ea5023db32bc30\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"0fee496c171ec528\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"a29c6335a9cc7857\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"ae870b762b2f09df\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"6213bc5ce8302178\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"c4586f2cbd553cf6\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"83dc5fe121d3119c\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"20dc958c447220b4\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"39fabad2e6a10f5b\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"d15444f88dadb3e6\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"215f279cb150f4ae\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"f704c2079bbbb4dd\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"1ff53a5d400fcd00\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"017a416b54ab60ae\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"fd0eeb9e8dfc838d\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"658e1aa955c30b56\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"3297986705af6624\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"17c2196e27495fe9\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"57fe3ae1865049fc\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"fe7ace65c7a0a425\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"2a5d7f0139dcc78f\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"4ac4ab38e49bbcd7\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"0550a4d3c81d0994\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"55b9fe3fff325759\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"326f46c73168b82a\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"a0670e87aa4d9ca5\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"8103125652531ade\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"e57a85244a8a76b1\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"6d55fc7e7e8b28db\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"47af1f5068476b5d\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"e6232b4ffe322e9f\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"fceee1cbe16cddea\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"4fe224b5dc73a31b\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"492a7e7f3e589a46\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"fdf861fe461be656\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"756402208acb1ac5\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"09333d0b6e29921d\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"8c9579db102d4fbb\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"ee3831a1db7762eb\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"cdffe361b9b0970d\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"0e0b3e35af9e3cbd\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"26b9e99565403ca4\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"69319120c7877f17\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"a6bab7ec741974f8\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"ff3fc38bf103c6b5\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"cf3ad5adb1e89d82\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"42120322fd8df531\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"3d0ff709665ce62f\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"5b8270f631def09c\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"2dd7aa6b793c8adc\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"6c02df5756b97a3e\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"da31ef36a43020ec\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"efa64613592787f0\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"71e5b1de7d807a0c\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"d80eae5b1c0a0482\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"ae96f13f38c1837c\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"7bf79538076e3ca9\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"149cb25f8140b5d6\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"40e8610cc52603bd\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"1e75917fbd375b00\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"3e59eecdce69cc82\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"619885089bfd3495\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"c40c8d3fede7df5f\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"d6a704d23c84fb32\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"0231989adabd9f01\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"3bbb1a1f602f8da3\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"268badeb8120afd3\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"c76c286a8e1164b3\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"8fddf4f591d7fd4f\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"e85d64c0529ca75f\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"d751f218bcc95749\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"d3330c4ee815eafd\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"bb9c3c0270071ad5\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"b9a00c397ae02768\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"e5ce1ce435d5e396\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"58b96b2f0843ccda\",\"/knowledge-medium/src/plugins/geo/index.js\":\"f706129fbbcb50b5\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"929f930f6430bdc3\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"6bef0f75d4c3492c\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"60919354bbb3a6cf\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"4437b3a119d823c8\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"27cc89aa59ba486a\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"a4802756b02c90ae\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"4c9ed066c069f6d3\",\"/knowledge-medium/src/plugins/geo/query.js\":\"76ff05bdac5353a2\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"ea04a254eca46b9d\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"0ca447a81f0076ae\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"e2f11f2806da3dee\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"2cac97523b4c881a\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"6484c543d3d3bafb\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"78762e98d661cf5b\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"61f17bda0b571a85\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"c82d95d849c9636e\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"e56925ccae72b9ee\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"4b11b9cc159eb714\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"0be2cafbdc6c6239\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"99c6dc41eb669779\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"06669bfa6672fbed\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8739fe0230d00bb6\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"71fe13f23e235d97\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"65d77acf80e92b6a\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"36c813203243dc6b\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"40e3addbad17d5e7\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"6a8cdad1a239186f\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"bc804c80177a3495\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"61ee3beaf57bf9b9\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"c7de3117c955f519\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"f30348cb96d0951b\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"c7d0d7b4f15acae8\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"22dc6c8833532c71\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"113c93dcec686e90\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"c62d0cfc7c39bf89\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"22ecdf917e0495dd\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"a399f5dae00d9ce6\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"2290ce459e49d64d\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"8f37bb45dc5c0cfb\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"850d8757a30f4363\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"e4eb29a1314ab87d\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"342a159bab3f44d0\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"944e503e6793db20\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"a066392478e8b461\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"0bf01dcb687df539\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"71d374bcde3152bb\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"bf0c1648b7939735\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"1832beeff33d9f9e\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"4d55af53de9b400c\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"f93ef170e8a19c0c\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"0194495bed27aa46\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"cc9d1eefdd321d8b\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"0d4ca3ebf5c2fece\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"f044720b86040de4\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"c859a0dc9c8838a9\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"da5f3d679e95709c\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"6fd01e65bfa794cd\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"f5edb0eb4bdd3650\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"bd80b0b1ed367b2d\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"2b3aa129fe951043\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"498bb526cca3b952\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"3c71bd42754ce09c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"cbfb75b26af244c7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8a3ba5a3b512b2b1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"3d2e8ea4a1d57d00\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"3404ee0044c1dc18\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"f933aa470be90450\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"11841d3d3f4964de\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"b296ea241a8fdf4d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"c19a1058cb171770\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"712c658d863ee33f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"d37d2226df61df92\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"68a17cb537be5ef3\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"b510e6d895eb48ed\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"aee42ba1217652dd\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"1380dfb508fb2680\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"9f6fa6a13f39d4b1\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"d9c718b9283dea13\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"159114ef7ae2e275\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"8540fd58bcb0f946\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"9a7bac88a3e8cc96\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"de98afd8e5c26cc6\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"9fa2c7744a480339\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"6d8c7025b8eb841e\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"c8d2cce1e23435a9\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"85d832e8cfaf90ab\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"ec707a2951d5e61e\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"5ff8a4e85912eaad\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"e46216cf7547cb2d\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"25cee660fcdb8436\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"eaf5bf727ee054c7\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"5f3e03287e20e24f\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"d45f34f8610a38df\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"4e3b840656e9bb7d\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"23a820021f5bbc6b\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"5c67f3972fbb8666\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"8e236dd54ee07879\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"143876f928d5e6f9\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"1f2da8bbb58b5aa7\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"34496c4171df7232\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"6994d19c13dee5b4\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"46c72a9cbe3d9c67\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"a8292423279b13d6\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"6061d34f65ce00b9\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"e455e3e56849aca5\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"34429987c20deb87\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"cbc9e3129add497f\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"eeaf0fc39c1dc455\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"af14eef9e05aa150\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"ef8ac2ef05842682\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"ee117c9b2bc12ea9\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"94ce863f3aea368b\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"0650dc10e2d9bc9d\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"93cbdf15e6e7565d\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"5fc6c4c9eb91a923\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"dee551c3a677d672\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"4f6cf2d99e943123\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"217da72fc6dce304\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"60ac9c388695d5cc\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"2d3cd3df4db7d6ee\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"e8a3c84ab736a447\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"95d2b4f2353ce91f\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"f5e8b11470de7b7e\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"c50da6ab014020bf\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"4244636a4b10b936\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"3ab30c4b531d20bc\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"8ec0e0e1381f7e59\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"3565b8714bab5b98\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"78ea34ebce4ba319\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"c46c836512c88772\",\"/knowledge-medium/src/plugins/recents/index.js\":\"e8231d2c4540802a\",\"/knowledge-medium/src/plugins/recents/target.js\":\"7194fa2099a29c5d\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"bd1fde1642caddcd\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"bd53a1cffdbd81cf\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"ba73dde57edf127f\",\"/knowledge-medium/src/plugins/references/index.js\":\"f94c3776c83ec095\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"c38bc45f85af614a\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"442299a1627753d0\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"f63e8a91fb3bfa3f\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"45e1304e5012f361\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"590af381fc5fc9eb\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"5d40249a045114e2\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"36d4591bc38d920f\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"6b212bd630aa3dd5\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"5ccfc3b3ae8f0c3c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"586cea60fe8cd49d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"4839127743488894\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"8c016cc8d14906ed\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"e12393e7dcb0840c\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"bc3cf87fd6e1b498\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"937f4598bc29d3e6\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"5479aeee8e229326\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"8eb95b8d45853b13\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"a6e68d6b905fa2a8\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"ced8e5453d3a72b7\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"dfafdd7cba5901af\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"c25296cc854d66f7\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"c57d5e99ed2cc298\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"5aae302907a8fbbb\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"a9614f8b4ffc3f57\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"8aea48ecf543441e\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"976b7a7347f7d16c\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"23a55e7a30df5030\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"b8b73aececfa2e6d\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"af3f37ed8de05837\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"7ff81d87abcdf9fd\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"9b12516ba1f58503\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"6b809837b5eb35c0\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"9604970ca0a4fff5\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"bfa33f3b3f3e29d7\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"d26def8c2a110a8f\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"6c4f13ddc7cb26ed\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"26cec77d05aee489\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"eb4a53abfa0d14f5\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"8850eae035dd7840\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"7e03066e66d4e77a\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"25a93d1e17752c0e\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"911b5b133c8effb5\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"d013009180f6cfea\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"50ced2843fa38ae0\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"12e0a67c671d869f\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"8557d5766c59fa34\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"474dbd5fed6878ad\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"43936a326d667e6b\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"a9d24ff0048c4626\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"2114f33adc1d1163\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"240738b62254983e\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"913aa9a13b5470f4\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"51280369f2728b34\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"6c616919e35955b1\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c79f129fef80ee3e\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"309d8ea8b610fcdf\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"7fac224160b97993\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"4b1578773de656e0\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"492c711dc9686508\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"aaa62315d2dfe965\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"250f513a02015f24\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"ff2d151d0da93782\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"0440207858b7e7d4\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"2911d035d5a2b297\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"26c44c8387505ffe\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"0e48c5e093d189ec\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"ddfe547b7618c924\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"5f489339a15ddd6f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"51b7b05445921b86\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"a94d2b82215ef123\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"507c07f1326f48fe\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"10b40354748e7e1a\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"98d668e47c080869\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d60781c3c316f31d\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"2db4acc11d90457e\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"08a4238429732c49\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"ebbeb59c5e754a7c\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"bf15e0cb4e0a4320\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"d3d12e1cfa05d2eb\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"3319787f74be7a39\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"d2c69a54c3bd2900\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"a1b611934e62f036\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"4bf82f1fcc0cb69c\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"ba9c23ffbb1e3ecf\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"576ef6a7e5b86cea\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"7d18f31b29b6cba8\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"ff7ad4a2cd0f5266\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"3d14775150a7b771\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"3906df065ad58be9\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"da8c73902d7904f2\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"97f8e4fab72e78b0\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"9b6286e35d1e0d5d\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"342979f48c51b7f5\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"99eb3b7ef1f4a428\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"4bb0b247b93881ac\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"7657ea1fefdff371\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"55d6ace6cfc5f78c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"8017803fdc4a91f1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"9a623d3942a6bf93\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"ae49ab4d376f05a8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"ff2b81b8f0916740\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"4549d2bf1f4d6ca1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"3ddf4b6177327841\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"df36b283b106a852\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"c4723351044ae7b7\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"35ec67d95ebf2156\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"221fc5efe3a04e88\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"03895929122896e6\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"5ea942d087ae215c\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"a673957dffef3f0b\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"a037be5d85c97514\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"7731c9b89ebd53c5\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"282746ecec5b454a\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"b18ecf4cae949728\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"cd129f2d7434e22f\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"d838729ec2130022\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"277d7a40b979aa3b\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"85a3bcd9de0f5ec5\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"d9f8ccf25ccca65f\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"a167d89d85b9e39c\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"22a0a80365620283\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"db81473429143e36\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"c05092169aef142c\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"c75f946e042c3894\",\"/knowledge-medium/src/plugins/tables/index.js\":\"07436cde22d0a743\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"0fe6a07b988a1b21\",\"/knowledge-medium/src/plugins/tables/model.js\":\"bfa3d4490fa7b94b\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"3c4fb1cca0f435d9\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"7e18875c8b8d8bc9\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"2746b18c9cab9540\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"7022d06a0320095a\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"3f067f4c3a2325a2\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"461bf6cc997756c3\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"484835f5883b8dfa\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"fb1a19f8ef280438\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"8489157885bcc07a\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"ed5af0d5ebceea7d\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"117330059d440644\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"4563b45bcbc8e129\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"5f08c46952f16994\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"9f021dbbf7c86f92\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"15cddc8ae83572d3\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"29c00d1e7c34b71a\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"f69300cd6e3e9eaf\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"3042387ac27c2f31\",\"/knowledge-medium/src/plugins/todo/index.js\":\"6b6cf83dbac7d89e\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"a484408d22eccac7\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"dc46b578c594eab4\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"9eae7ce653d98dbd\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"b1dcea2244d67b4d\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"780d1696c99835e0\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"022f74dbbd1e219d\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"d46bf470979f6f74\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"4f6e3d9c28c874bb\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"7541d73cba04c55a\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"ae02c2243c7744e7\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"1e580f82fe9e5e17\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"86e6a4ee73832dee\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"2d321b56581e8cc6\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"fe11d872a97e2cc6\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"ee68857953ebc40f\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"adef7be5e2fce2cf\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"d072dc0ab1b71b09\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"fea898d0b3b4fcd8\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"45ab9418533a1da1\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"d2bedc74d20bee41\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"be029033e93200da\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"8bbefa8138176f70\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"b758c1fe6b6a80e0\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"9e6692df18782e5e\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"a3dc94f8a1d112e3\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"c466f43f80e96f1c\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"e59b2ddbd014f210\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"998d645906b60a14\",\"/knowledge-medium/src/registerServiceWorker.js\":\"9869b1503194466a\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"26d6e1d20b3dff47\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"cbbac8b816d796c7\",\"/knowledge-medium/src/services/authStorage.js\":\"74a131e4883a2823\",\"/knowledge-medium/src/services/powersync.js\":\"d0b8192f1c48339e\",\"/knowledge-medium/src/services/supabase.js\":\"48147928dcac741d\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"8867bd33a522bd27\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"3baa722918e3c537\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"b8654d2eab7fe5b2\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"1fe0cabfe475ec27\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"4be7d6b0dbf87c31\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"79217e1b808d53cf\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"98959ba0cadf1924\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"7df432ff01270a2d\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"b352b014f021c24a\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"f191ab3c4f239790\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"134e86e653d61910\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"82af898be25cb756\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"2d8a10ace8aac84f\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"3711482d572565a3\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"79d9acae9fca9f84\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"05e069d342f2f191\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"42928fa695ca0323\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"ac2da7ff6961b83f\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"05295bb6d473e7d2\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"d3ae277451acd5e4\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"d2868ce2e9ace46b\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"f2d23fb158711ff8\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"2211a017be14d672\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"8c0fd024d9a330f8\",\"/knowledge-medium/src/shortcuts/types.js\":\"81fe5f1d41ac7a61\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"cd852bb35a838d7d\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"8161761dee9eb701\",\"/knowledge-medium/src/shortcuts/utils.js\":\"634c026064e7058e\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"bc9510ffc5c6d6dc\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"022fa8b8e4c85036\",\"/knowledge-medium/src/sync/byteTransform.js\":\"64a9d6da0aef5d40\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"e9bd39ac7663c113\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"44b1d2842c867421\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"bb05afc7bb92b129\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"acb27aeae2a48b31\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"053eb3ff7aa69484\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"42fae227fc5db484\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"ad8f698798728cb5\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"e24263f37eb2ada1\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"9b6f86fb712c88e7\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"21158a3f6df2d1ce\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"2538d036dcb61577\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"65901ca1048cef22\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"6f57fa8d059d0c8b\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"a90b3d932bf555f2\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"c1c4684692a990cb\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"d41c7da71aa93464\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"d50c35e5fb7711e3\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"5e6fcd0e0cb1f950\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"e57aad90decb61a0\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"e65226fa632171eb\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"4a4a22132725675c\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"d454d9a3093bba97\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"026a135533811e15\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"f73bc37b15f14ac7\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"c798afa80eae364d\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"ce663abf9a7e1fde\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"534c7cac2886531f\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"70d05f3c3db17c79\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"7e84ffedea550fc6\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"23075c8757894ed4\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"3543583ee670c487\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"850355640742f685\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"3897b42817c14b4d\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"ae10bb83f35c7d40\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"67d76d4056a28a64\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"5203cb2528019ea7\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"47eed4fa0913d460\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"dea18674628449b2\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"dda4411b1cedbb7a\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"8d4e99695e5c310c\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"75d36aa49c3d835e\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"f947b991db5c3d04\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"1fb9c5ab0bda8e47\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"749f48c436d054bf\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"25460a065aa7eb17\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"53441840d30ac536\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"572cff26e2152654\",\"/knowledge-medium/src/sync/transform.js\":\"6fbee7431471e851\",\"/knowledge-medium/src/themeBootDefaults.js\":\"8bbd9b33416268e5\",\"/knowledge-medium/src/types.js\":\"b537d9200b6f1856\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"70b6bb6506272979\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"83426017ca289e1a\",\"/knowledge-medium/src/utils/array.js\":\"2c3109dbca190a3d\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"31205205074ea3fd\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"cdc7ae48c0173fed\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"16cfb0948c7e44b6\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"2de63a05b23f399d\",\"/knowledge-medium/src/utils/callbackSet.js\":\"be872b0e7e7a258e\",\"/knowledge-medium/src/utils/clientId.js\":\"9b05ad61b037eb17\",\"/knowledge-medium/src/utils/codemirror.js\":\"4ba25c266acd0472\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"9968f78c8191790c\",\"/knowledge-medium/src/utils/copy.js\":\"f0ec20965bc44eb9\",\"/knowledge-medium/src/utils/crc32.js\":\"ce2341ec504ae4ff\",\"/knowledge-medium/src/utils/dailyPage.js\":\"9331ac56d359619d\",\"/knowledge-medium/src/utils/dbForensics.js\":\"daa0cf72d551a1de\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"d22f6b7b795f8b91\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"171f47a6f9f84b68\",\"/knowledge-medium/src/utils/dialogs.js\":\"41c6691775c92519\",\"/knowledge-medium/src/utils/dom.js\":\"3b1ac7265b314f7c\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"74472c05b8e3661c\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"36570bde760bd3b4\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"0958b51725a109f4\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"a1927799d2316965\",\"/knowledge-medium/src/utils/flipSlide.js\":\"e6bc41bc23ce4afc\",\"/knowledge-medium/src/utils/fnv1a.js\":\"544fd305747a26ea\",\"/knowledge-medium/src/utils/formatBytes.js\":\"640d21ebadd0aa5d\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"79ff22931119c50c\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"1b61810a27a17e88\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"b545baae10dca83c\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"11e58e34f9e3afe3\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"386857bd23be74cb\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"015a3ee5f8adda65\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"ce61a1ace34f5cc4\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"ea2a0cd34c42a4d9\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"0786eb6850385348\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"92b2e84584a50289\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"acfae3b392f63277\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"5a2a24b0a4d6d391\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"72b60efe53e5f4d2\",\"/knowledge-medium/src/utils/markdownParser.js\":\"ab64470ccd12544b\",\"/knowledge-medium/src/utils/memoize.js\":\"3ff43e96ee2385db\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"e3661134ae50b9c2\",\"/knowledge-medium/src/utils/nameList.js\":\"60cf09437043a5d6\",\"/knowledge-medium/src/utils/navigation.js\":\"4770849d9672b254\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"47076186c011d7d2\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"a128a3a50ece80d5\",\"/knowledge-medium/src/utils/panelClearance.js\":\"c40305bf5f6de551\",\"/knowledge-medium/src/utils/panelHistory.js\":\"31640764f637f2a3\",\"/knowledge-medium/src/utils/panelLanes.js\":\"faf32a588bac29af\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"75e155c9a6a3f197\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"4fd5e126dd0e6117\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"de95442fedd59b70\",\"/knowledge-medium/src/utils/platform.js\":\"d6e6d1997c5a3eb1\",\"/knowledge-medium/src/utils/pluralize.js\":\"333b045838dd70b0\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"dd47e23f97c90b9a\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"11bf11eebdea43a0\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"aa29b3ef11c86099\",\"/knowledge-medium/src/utils/react.js\":\"b4ccead016b730a4\",\"/knowledge-medium/src/utils/relativeDate.js\":\"dc895bbe8369becf\",\"/knowledge-medium/src/utils/relativeTime.js\":\"ac613a86d29a5c08\",\"/knowledge-medium/src/utils/renderScope.js\":\"7030b5195e719668\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"6a26ac316b906d3d\",\"/knowledge-medium/src/utils/routing.js\":\"533851a0daa1cb64\",\"/knowledge-medium/src/utils/safeMode.js\":\"e297bbe43edfb426\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"21a51ccf4942ed3f\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"203c4984d50be6cb\",\"/knowledge-medium/src/utils/selection.js\":\"2f382b9e889762bb\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"15ee66dc5a079738\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"035657bf0cce0c2b\",\"/knowledge-medium/src/utils/state.js\":\"d6ae29af4f5556c2\",\"/knowledge-medium/src/utils/string.js\":\"29adb01e4152bf7e\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"6d5e386c1114b85b\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"93c8c0933b5c05c4\",\"/knowledge-medium/src/utils/toast.js\":\"e7d4941e465d0eb5\",\"/knowledge-medium/src/utils/toggleStore.js\":\"fd3305d95dc557f7\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"9182243b53d813e8\",\"/knowledge-medium/src/utils/userActivity.js\":\"cb938021c6bb647b\",\"/knowledge-medium/src/utils/viewTransition.js\":\"d9066d8a521f482a\",\"/knowledge-medium/src/utils/viewport.js\":\"c290ee73337d7fef\",\"/knowledge-medium/src/utils/webLock.js\":\"53199a638e78683e\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"08112681224072e6\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"35e8fa16c8a6ef0c\",\"/knowledge-medium/src/utils/zipArchive.js\":\"7b8d0a427897df39\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"97ed55675587d1d7\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"dd6a688b6eba1085\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"94a40c7cd02d9482\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"4aa407c188a1dfe8\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"a41afd0743fb97b1\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"b0bcf776a04ced16\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"50304bc413acedc5\",\"/knowledge-medium/src/vendor/react-dom.js\":\"ba3c050729fcc313\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"93606ecf019653a2\",\"/knowledge-medium/src/vendor/react.js\":\"d364ec16657277cd\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

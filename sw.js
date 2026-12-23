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
		buildId: "69ccc4212f71-6563abad",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"5c05bf2c15ddba81\",\"/knowledge-medium/index.html\":\"5c05bf2c15ddba81\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"aeabc631a7b3a392\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-BoiCHRrK.js\":\"f197224b415cba4c\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"883befe2b24af3d5\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BH1bQxfY.js\":\"4f42851b41163867\",\"/knowledge-medium/chunks/FacadeVFS-Cyo0hGlW.js\":\"d2cfb3167e481abc\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BoYYh1qY.js\":\"6d7af988efa8475a\",\"/knowledge-medium/chunks/MemoryVFS-zIrGeIk_.js\":\"589c00120f64a71f\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BQv2qmQF.js\":\"84d9040ae446fa08\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BSnY3ljF.js\":\"8e10d4ee22cde259\",\"/knowledge-medium/chunks/Preview-V2XGLwZX.js\":\"734dce293597df5d\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-C7XWsQhD.js\":\"fb44afd81f4432b4\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-D2JmvdZu.js\":\"237bf5205e4633cd\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-B2ViHx5k.js\":\"d06f2b0e5b31dca8\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-CNuhDd5V.js\":\"122760662165879a\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-B2pak-BV.js\":\"48c7bd3d252a9ce7\",\"/knowledge-medium/chunks/react-BBN-wJ2q.js\":\"90b95b6ea3f583e7\",\"/knowledge-medium/chunks/react-BBQYJPmP.js\":\"d43b13f747ffbac9\",\"/knowledge-medium/chunks/react-CPfHAqH2.js\":\"3ccafd527d83a07a\",\"/knowledge-medium/chunks/react-Cd1U_O0r.js\":\"4c453290dbe01284\",\"/knowledge-medium/chunks/react-Cyoh_qzP.js\":\"47d9fdc83bfb3b2d\",\"/knowledge-medium/chunks/react-DXDRvnSu.js\":\"2271e312d877db5a\",\"/knowledge-medium/chunks/react-Da9EBbyX.js\":\"97bf26d6a4439d29\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BtpeXTrH.js\":\"ac5cf26010e28e24\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CyJv2SVf.js\":\"58f53a9bf0bed005\",\"/knowledge-medium/chunks/react-dom-server.edge.production-2LBpz6OX.js\":\"2565ed097b2bf770\",\"/knowledge-medium/chunks/server.browser-nk7cNpaP.js\":\"735fe6a32988b3d1\",\"/knowledge-medium/chunks/textarea-BQVfMrCA.js\":\"a1c24f56f9e88589\",\"/knowledge-medium/chunks/ui-DKqtHcRd.js\":\"8b90a8db260d18f2\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"e010081c2e13fe17\",\"/knowledge-medium/src/appUpdate.js\":\"c8099c730fac7d71\",\"/knowledge-medium/src/appVersion.js\":\"bc45ba78c6e93858\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"996b494426c1e175\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"5edb85a1de721c0f\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"0c109dd92a0265b8\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"9f65581fd5d3a20b\",\"/knowledge-medium/src/components/BlockComponent.js\":\"6038f3ee2ace2b02\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"c83bbe0239dbb16d\",\"/knowledge-medium/src/components/BlockEditor.js\":\"64e24f9a470c6252\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"52ef3b405076b278\",\"/knowledge-medium/src/components/BlockProperties.js\":\"04d3b308783cc6ab\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"583d2d9a1d45c5e5\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"6ae03142222e3623\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"12ab5eef9cd54d14\",\"/knowledge-medium/src/components/DividerHandle.js\":\"743324ce6ee4dc58\",\"/knowledge-medium/src/components/DraftEditor.js\":\"dc1ded820537f451\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"8b0df337aac8609e\",\"/knowledge-medium/src/components/GutterPill.js\":\"d01dc64f3996990f\",\"/knowledge-medium/src/components/Header.js\":\"2c25583631d42d09\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"20e163a5eaa040fb\",\"/knowledge-medium/src/components/Login.js\":\"0ce501890caa04f4\",\"/knowledge-medium/src/components/SourceReview.js\":\"080f2f99fe8829c5\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"73d4a476565f991f\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"2ea9a9859a29b7c5\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"c206c9b0828ef795\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"897b3d5bc09d1dba\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"72fe05bbdf0582bf\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"09b7e73184e1ae7b\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"0eb1411b59dbbf7d\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"1a68df31044ce485\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"a4de97922914a9ec\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"3f3fcf3040bbdc6c\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"193aef7b19ede44d\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"6978f58b8ccbe4c6\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"79eaac7218005bfc\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"105864a473a07280\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"12ab2bdd4945a442\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"a226a9b2aa3d72f6\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"f928f5f74708b532\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"84ce108009078f7a\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"3aa871bedac445a5\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"4bb878dc67056551\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"822f59133f39f74c\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"9f9989cc382098e6\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"f94d86c056464069\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"abf963841347cc2c\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"6b45a99fac367ce3\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"13fbd36c0c4bad58\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"e8f4dacecc3b0997\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"e04a24d0d44d020f\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"e6448254ed3a67ee\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"26c5391e41b47f4a\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"55cd824fedcd9a2e\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"47a3fc49a95b2faa\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"f45f05cffa9f9c44\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"77514f4bb07042fc\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"e21ac0344b44349e\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"a8a875bb76b6b99f\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"232de7f75e46090d\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"04246bd1051fc300\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"f89206c414db8678\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"02245945fc8ee6dd\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"84510511e5e09cf5\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"919f0eda50c16a56\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"b1aaa5ce781d105f\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"1d06286450475be2\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"d2ce9dcb3a2f266e\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"0d42129a004940c5\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"8e8d8fd1da34e274\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"60769a84e38b5324\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"949ef45b3af18e81\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"a0a1ad135a44e8b9\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"d4cda066183e3d45\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"017a1fa8558a113a\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"cc30f9d509f9310b\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"34a2484f37e7cde5\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"c9d48058e78b4ab5\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"8e3f491e47975c13\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"73f666d5e6bc9536\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"6d8bd53b05f3ed1e\",\"/knowledge-medium/src/components/ui/button.js\":\"3b508a0cccfa7235\",\"/knowledge-medium/src/components/ui/card.js\":\"006a3c3da7b174c9\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"4273b4588c3ac759\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"ae53d06c7f3eb3fd\",\"/knowledge-medium/src/components/ui/command.js\":\"fc031a264ff4b621\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"5c864d784c65620c\",\"/knowledge-medium/src/components/ui/dialog.js\":\"86334d18c7ffa68d\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"e6f0925e4a197562\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"f564f8222453c449\",\"/knowledge-medium/src/components/ui/index.js\":\"d7e5a9cc3b3d7ecb\",\"/knowledge-medium/src/components/ui/input.js\":\"676e7c4cb5a16a29\",\"/knowledge-medium/src/components/ui/kbd.js\":\"4185a5fa87953320\",\"/knowledge-medium/src/components/ui/label.js\":\"066515d35cb7d105\",\"/knowledge-medium/src/components/ui/textarea.js\":\"a9d07a51690f3099\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"99be91cabb3e6ba4\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"714b334975ae3c97\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"a09b77ee555af08b\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"38664b1beefb777c\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"12d4c94c390fe6e4\",\"/knowledge-medium/src/components/util/error.js\":\"0f733d804611080d\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"e4d02d800b07659d\",\"/knowledge-medium/src/components/util/suspense.js\":\"c116499c8e27d43c\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"a5a2b18b476b09b9\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"f4988524d5cbc2ed\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"260e86a59d4f053d\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"8adf52ce80e8564c\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"d5dff3c73c4dab20\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"5605ddca26d1c9a6\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"4c0dcad22d35e582\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"6cf9594b8d8d2aea\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"ea68c19ad7bb2e2b\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"a2f2def1b371bb37\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"99903261641b7d44\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"9681640cba23357e\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"7a3fddaf1f609b74\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"ffcb25c06e041ac9\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"5118d76efe5dea60\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"d51c3b1ea3592681\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"55e665026b54b944\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"147bba6b0be2ae5f\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"9e573d294bfe4334\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"8ce891a2fb2cd548\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"f82a656f28a855e6\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"b1e21c01ba1f2efe\",\"/knowledge-medium/src/context/block.js\":\"f169cd6d32fe7431\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"1c3f66b8e1d52e52\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"b240ee17d79bc9c8\",\"/knowledge-medium/src/context/repo.js\":\"9700db40e6463e1f\",\"/knowledge-medium/src/data/aliasClaim.js\":\"dd293b323ff2f7f9\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"3da01dbd1f7a6026\",\"/knowledge-medium/src/data/api/blockData.js\":\"df369300b97fe3d6\",\"/knowledge-medium/src/data/api/blockType.js\":\"460f2f747081a859\",\"/knowledge-medium/src/data/api/changeScope.js\":\"227f87f2fd9050d1\",\"/knowledge-medium/src/data/api/codecs.js\":\"82556d3a1543a80e\",\"/knowledge-medium/src/data/api/derivedData.js\":\"1ad90d8b7d105a98\",\"/knowledge-medium/src/data/api/errors.js\":\"b534db9792d87159\",\"/knowledge-medium/src/data/api/events.js\":\"eaa2d6bfe9223b38\",\"/knowledge-medium/src/data/api/handle.js\":\"df4f4447f9db664d\",\"/knowledge-medium/src/data/api/index.js\":\"39ddc204561e30c4\",\"/knowledge-medium/src/data/api/mutator.js\":\"8e00d4d64c2f18e6\",\"/knowledge-medium/src/data/api/processor.js\":\"ae9d26797aa17d09\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"8af0d0933b0f7379\",\"/knowledge-medium/src/data/api/query.js\":\"4c387698b125f5ab\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"1a80415c790b634f\",\"/knowledge-medium/src/data/api/schema.js\":\"df4f4447f9db664d\",\"/knowledge-medium/src/data/api/tx.js\":\"df4f4447f9db664d\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"075e7f96c2dc5642\",\"/knowledge-medium/src/data/api/user.js\":\"613a10999e26e4aa\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"6b92b12ceaa064bc\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"747676aa27b1e43c\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"c2c43eb3ec5f1b4a\",\"/knowledge-medium/src/data/block.js\":\"65c68bebb2564932\",\"/knowledge-medium/src/data/blockCache.js\":\"351897da5bc9851f\",\"/knowledge-medium/src/data/blockId.js\":\"c7d259052bc1a481\",\"/knowledge-medium/src/data/blockLiveness.js\":\"095c92d97a254f8e\",\"/knowledge-medium/src/data/blockMerge.js\":\"b6d84ff99a8de6cf\",\"/knowledge-medium/src/data/blockSchema.js\":\"925a75e71a42be0e\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"4a7d1a8354e95936\",\"/knowledge-medium/src/data/blockTypes.js\":\"fff9e7d416856a9b\",\"/knowledge-medium/src/data/childrenView.js\":\"37e915453b24f0da\",\"/knowledge-medium/src/data/clientContext.js\":\"65ec751cdce0ab18\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"012ba068eb6484ab\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"bd90f36821e8e83e\",\"/knowledge-medium/src/data/derivedIds.js\":\"b89270334692fdde\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"1474be3adc1c2b96\",\"/knowledge-medium/src/data/facetBridge.js\":\"2ff5dc0ed5646787\",\"/knowledge-medium/src/data/facets.js\":\"0d625bb88ec11874\",\"/knowledge-medium/src/data/globalState.js\":\"25b7b22478d94491\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"9bd35f9923e485c3\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"a9d75f2c13fbbd04\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"7ca3c5ffceedacb3\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"d0fce5ea5f549e31\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"424d32e41caa7f54\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"ffc698b2bec30b24\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"dbe2dbcdc40b996a\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"ddea96bbe7416408\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"230244e17be7923b\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"be31201d294e79d9\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"64f571986622b06e\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"89275525a44b8980\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"811ae7cefff0a7e1\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"79b394d765828611\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"c6de3bc93682f662\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"161ffb91228b59c2\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"a876f5fb0a7be71f\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"01640eaed7e54971\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"e36bc7f4a28ba22c\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"360c0103954975a7\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"74f86d69329dcafa\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"81d0728c700c2f35\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"666e778aebb97f33\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"8b6d595ba1ec22bd\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"8366059ff40c89d0\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"342700e3e49f42e5\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"9e9662705b0e8200\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"aa2109d243f7d02c\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"b9bf46b871815aa1\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"6c440d3c582176b6\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"cf3c57b2a0570171\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"f744250e0d1e2cd0\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"1e9c870a5be8df42\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"ca5cf5892c9507bf\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"6b60d5496d3b704d\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"8bcbbdde8d91999c\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"e52e6f06cd8f9b21\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"0dce28272833c02f\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"45b8a0e6d5fb0be1\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"816ffc8dd71fd612\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"93e07a1771f1ed7c\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"e0401252af1a8e49\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"0936682222c3af3b\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"9914587a5a8d5964\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"1ef3d9d10bb06dc4\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"7b0518dfc08a5f10\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"b66d005e52065c53\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"c5aae2b36af131f7\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"562cccfcd146ad72\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"8cb4374d4f5a97a3\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"0194e43bc49178d1\",\"/knowledge-medium/src/data/invalidation.js\":\"ca6ccbaeb169ede2\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"9da4d2550dfb7661\",\"/knowledge-medium/src/data/kernelPage.js\":\"7998ee385c64acc5\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"72f14aa7f71205f6\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"d8a74ef8e9259845\",\"/knowledge-medium/src/data/localDbStorage.js\":\"4be5900b2a33d886\",\"/knowledge-medium/src/data/localDbVfs.js\":\"e13573ee35e92884\",\"/knowledge-medium/src/data/localSchema.js\":\"aef2bbd8b14cc2de\",\"/knowledge-medium/src/data/maintenance.js\":\"3b24374064f0e90f\",\"/knowledge-medium/src/data/mergeProperties.js\":\"a0caebd618ebda5f\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"64d957b42fde3d89\",\"/knowledge-medium/src/data/migrationsPage.js\":\"806b958108d1a50a\",\"/knowledge-medium/src/data/mutators.js\":\"6bd882310cf0c0fd\",\"/knowledge-medium/src/data/orderKey.js\":\"acf188699330a184\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"cd7bd7a466262493\",\"/knowledge-medium/src/data/outlineSurface.js\":\"2cb62e0280f6f9c6\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"1ada5f5b9b5a4e71\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"51181d9900edf6d9\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"c5ad2e3f6a9c5410\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"e1e55729c86f8dcc\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"74234c93c9646f9d\",\"/knowledge-medium/src/data/properties.js\":\"60f38f2623c5b9e6\",\"/knowledge-medium/src/data/propertiesPage.js\":\"07701d87d8978b7e\",\"/knowledge-medium/src/data/propertyChildren.js\":\"35b340a2343e27a9\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"873bee55a38835fb\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"4e5fcad431721c39\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"85bc1058135383ed\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"bce053dea8e6f1e2\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"a505c89b39ed95b3\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"e66722faffd3f597\",\"/knowledge-medium/src/data/propertySeeds.js\":\"36693865f233b70b\",\"/knowledge-medium/src/data/recentsPage.js\":\"9f5ac72a15e3a815\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"86e82a5318849ead\",\"/knowledge-medium/src/data/referenceBlock.js\":\"af02005f00256a09\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"252c88cdf6f09331\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"0048c6dcd51189f9\",\"/knowledge-medium/src/data/repo.js\":\"951573a12a317b96\",\"/knowledge-medium/src/data/repoProvider.js\":\"932e84da36f49aec\",\"/knowledge-medium/src/data/rowProperty.js\":\"8f1402337c275a6c\",\"/knowledge-medium/src/data/searchFilter.js\":\"6c0f9d7ee81a469a\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"9f03de029f729181\",\"/knowledge-medium/src/data/stateBlocks.js\":\"723f7f04a7f0dac0\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"5bd0f0abbf7d2e96\",\"/knowledge-medium/src/data/structuralInsert.js\":\"669b5d88a22aa2d6\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"1ec874d4c99b98d4\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"494452beb9007709\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"09a8312e625d843b\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"a007d4e5484d62e2\",\"/knowledge-medium/src/data/targets.js\":\"da0e5bc00d0efee1\",\"/knowledge-medium/src/data/typeColors.js\":\"a555230628bd8a9e\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"21d10f5153d88b30\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"ba6f8c6efa427640\",\"/knowledge-medium/src/data/typeExtraction.js\":\"996ae11f3ef3afd5\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"392abecc3b1885b3\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"26cde311a6e31c62\",\"/knowledge-medium/src/data/typeSeeds.js\":\"4e1b47cabd8d85dc\",\"/knowledge-medium/src/data/typeTagger.js\":\"fe75a450f55cbaa0\",\"/knowledge-medium/src/data/typedRecords.js\":\"99c6ed15190a632a\",\"/knowledge-medium/src/data/typesPage.js\":\"9b3d20eba7d516d8\",\"/knowledge-medium/src/data/userPrefs.js\":\"58ebdd8ca7779ea0\",\"/knowledge-medium/src/data/userSchemasService.js\":\"76e54780b4584c55\",\"/knowledge-medium/src/data/userTypesService.js\":\"c58553f4cb380ef1\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"b0343d5737e50362\",\"/knowledge-medium/src/data/visibleChildren.js\":\"3aa52d1ed9d8170d\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"6ce1fe3b965031fc\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"6827d1b005e6e9a3\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"0ee48a8f3a0eb4c7\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"fcd920d84868d635\",\"/knowledge-medium/src/data/workspaces.js\":\"63771edf66e7b711\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"94d4251188b19306\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"1a0a06992d2159fc\",\"/knowledge-medium/src/editor/atTrigger.js\":\"6e0a46b56cdd7991\",\"/knowledge-medium/src/editor/autocomplete.js\":\"e80d8dce45a3b67a\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"9fd7a37ecd96de46\",\"/knowledge-medium/src/editor/contentFlush.js\":\"da35d759fee3a8f9\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"09d44e7907b5b1ac\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"8236a86c958abee0\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"cd2c9f4c7052687d\",\"/knowledge-medium/src/editor/insertImage.js\":\"51eb078b2a54aafa\",\"/knowledge-medium/src/editor/openReference.js\":\"4a2861b8ac6c7f2d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"c575aae7af4ab751\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"b5cc6e790568269b\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"f95c5e1bf1538f17\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"16ab8a6aa50dfbd0\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"9398b7ad880aaeac\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"230413dc0f6e30cd\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"a25c2368b6326112\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"897a73c47f44c071\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"b6d4db0ada07a693\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"d1ee1090e5510b02\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"c91b1d72bb435c80\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"dcc582a5ecdea925\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"68a38db88ebf71ef\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"88c577e4cf969f73\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"4b9fd95b6ae944f4\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"917fc79fd0b31984\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"454e1a2efe57dfbe\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"e59b2276a4590030\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"5b1f3ff9054d670f\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"2f4653ffcb44fe65\",\"/knowledge-medium/src/extensions/core.js\":\"aa435bf43a4eb2d5\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"06a6dca753a3620f\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"50fbf7a7b8540540\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"b97f23bed9737071\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"e8699ed3783174bb\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"28169593fb9a923f\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"346bfb87a55ee47e\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"38fc60f3c3ed3420\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"4482808cb7600ce3\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"731d2f12991f4249\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"58d7dc134f75f740\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"d0d045cc5ef1a61d\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"307b2ff3aef6d6d1\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"1bceb5f0e0aee6bb\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"c4c18e83da537d86\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"5cea2349949d3268\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"c703dbdd1af4ffd8\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"8f9954f01fb91022\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"834b133497b8a343\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"1ae91bff335b0d44\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"1051629b8455fe25\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"ce63148aed347c7c\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"47dc718e7ec7e69a\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"d069a2542386e3f0\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"34860c050c119efa\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"cf1222e0f15f6572\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"2ab679b3edbf84d4\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"1befc6b3614b6e4a\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"e4a090629f18a014\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"f84ed96fa223d1eb\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"e0e6947a4041fa0a\",\"/knowledge-medium/src/facets/facet.js\":\"e01f679f11038b57\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"780bee407cad69f6\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"67f7382271d1191b\",\"/knowledge-medium/src/facets/togglable.js\":\"08d1c31ce3799751\",\"/knowledge-medium/src/facets/variantFacet.js\":\"d80057b852b777d5\",\"/knowledge-medium/src/facets/verbFacet.js\":\"ffa2ed5132831747\",\"/knowledge-medium/src/hooks/block.js\":\"478e55b9dae23d3f\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"72958cedb28d0ad3\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"92cf4dd3e74fe20a\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"c16af413dc50fa43\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"56feef741d93cc19\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"881d24e4c5d2cf00\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"0e570c1e48c6d179\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"fe0821dc42a942f6\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"fb6d1bbae575bb46\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"14dfeeafbd85fb79\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"a6f38867b3cad8f7\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"97b169b114d73af5\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"475820a6ff0a7908\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"5bf84b0f31de875a\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"772cf9a3a4ca8387\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"8841f8db80804824\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"326a2f3936f1d087\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"b17da2c480884785\",\"/knowledge-medium/src/lib/utils.js\":\"8314569dadbc2ab8\",\"/knowledge-medium/src/main.js\":\"4d8db336f671d725\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"6fdf8d594930caba\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"ed7aa8dce0b4a202\",\"/knowledge-medium/src/markdown/context.js\":\"a96f977f5eaa690c\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"3d82c11ba6acad5f\",\"/knowledge-medium/src/markdown/extensions.js\":\"48cd663d9c4da7f4\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"74fe119e4860f31f\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"96b27074d282432f\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"3bbe88461c9f8f7e\",\"/knowledge-medium/src/minimal-editor.js\":\"e5b008c2ad645778\",\"/knowledge-medium/src/paste/armedCut.js\":\"316ded4d45d3ece3\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"9d327d34b2f8b0e6\",\"/knowledge-medium/src/paste/clipboard.js\":\"46eaa66450e651d9\",\"/knowledge-medium/src/paste/decision.js\":\"870d3d48b3d6ca4d\",\"/knowledge-medium/src/paste/operations.js\":\"6e2e34924c5d4f82\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"e74b658e5b17d986\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"815c88f951f0a410\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"7dc8637867c24f91\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"be5a3358b0f22032\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"f81b17b981e21197\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"2e1021ff751784b2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"2366f3bca057cebc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"c36bb15221ed22b9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"8682fa297ef1aae7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"19add718776e397c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"c81afe067c4e162c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"2ad5971f293f93af\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"ce6847a14e75ded2\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"66da095621b044c9\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"d957c0a380a77902\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"cb9090864f3ce99f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"7928cf22574499d9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"c42c0f881d3b043a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"cc01429377fe38f8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"371490a6d95e41ee\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"07863cde450d244a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"6349cd3a52aa2b8a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"e6d30bd9b8704c32\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"72217b65f4fa4cb5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"792d12d7e081ecf1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"13a283ab30a6d4b9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d2bc529df4f18a67\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"ba588f46d08220ad\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"164e23bcc9b9788b\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"650318b6ac9ed66a\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"8afbb8d1be8cde8b\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"7408577aed553fc8\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"5686c53ebffface5\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"bffcc1672c95767a\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"26a3314fb29cdc46\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"f560082a53416eb9\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"3d6a4fd9c1cfee45\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"2f9a941d6a8b82ab\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"179dce9e7767cbcf\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"3f8f93e69d22ab54\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"a3b1c410f30bdbf5\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"36a03671a140b5dc\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"2353dfa466f81d76\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"daf5feda0be23109\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"1cb6a9a9bdba9574\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"6859bd32102d2cbb\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"6ae21a706336b793\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"4ae6bad8fa01c9d9\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"a32c50d4a34d76f2\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"60496df146062f78\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"d400d0e73f816870\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"b5f3f6e274a88f45\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"48ad4bd49b74cf33\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"9b066e2bc2e4d3c4\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"7343ba85d3f43d34\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"1fe3e56237ef76d7\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"6bde9a4b23259adf\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"f2e968030efff66a\",\"/knowledge-medium/src/plugins/alias/index.js\":\"1ea22fdade3eb203\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"4423342c70c5d130\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"f817c68ffef0be17\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"fcc9994c856767a1\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"82ada9738c638845\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"696c21fd0a898a0d\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"2c304d56ea0bcadb\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"c76c0d83101d1b31\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"71fee2edded97776\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"2e44bcc305847548\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"d8b67684d7938689\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"0e887f4e77e08f79\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"d8b109bff5f16878\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"bf579dd0a8554664\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"14b6572ad8375d2c\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"d85258bb49d06317\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"20bc8cc42e38fa07\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"c795ed8f6acf5591\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"1d4daf5781054f0e\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"fb50536202317365\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"05c58c65f9a47692\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"5c3c633bcd369748\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"578296774c625ad2\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"bb90c6bce174c395\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"c93dc11faf6e99ae\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"625310fc1b1481e2\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"16671ff738341049\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"c1907fe6200e9434\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"1711dc8ebfb46899\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"dd1d5d89412b0983\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"40330f24e48d2d4c\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"076a985519b1b641\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"7fbd2b345f013e38\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"8640bc385d0c1351\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"98b2f49469b3597a\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"8c9ee11243c95fd0\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"a86f698c12eddcfb\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"e7b4fab59e142a46\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"82526b56731d4f0e\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"5ffbb7643587ffb9\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"cef841c7d28d17de\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"4a2e020b141e37e2\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"1730bc880abd2ff3\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"5456b189818be8b5\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"ea73cb41f168eed8\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"824307e83a0cf058\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"68fd7df0cb5b67bd\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"96e8616e821c294c\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"87e07845fd4711b4\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"f811121b4f6f1569\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"7dcc3df69d5d4558\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"c724fca7235c7f5c\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"eb980ce3ce0e845e\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"3f7d1276ca00193d\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"cafba9d80abd436b\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"740ea7a28a3ca26e\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"002861a5de8e1527\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"7d0568ac4cbd99ed\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"ea0092ee307e7cf5\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"a7405bfc0fe945cb\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"f1b98f8ee63e282b\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"3188915727a2ed6d\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"1bcc2609f179a62b\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"a624467195942004\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"c55500aba65fa237\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"a50661f4a7f5a42a\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"626c7b6b73425f96\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"d75a495e8f9bac09\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"36bd3ef9a0ed6298\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"125d3daf28458956\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"03cf0fee9c1dbb30\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"4bda39c07106d09d\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"985b759e995bc65e\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"d537cf3746b7dac8\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"3facdf8737be896f\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"ef7a1e37b684a2b5\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"cf45f6cafcfe7041\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"a09e4f1dc9fcdbf5\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"16071072b8c23289\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"e48feb40e29630cf\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"3ff5c55ae8e56dc9\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"006dd3f90ab0abf3\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"e3522aac081aa94b\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"8b4e9ab430d0b8e2\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"a5de597f4e0b4dde\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"cdfc9ed6101f417d\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"150471d4b6385f4b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"ce82a6dedfec2f8a\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"ae4799ffc12a9460\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"f7ad0c1404febd70\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"7ecc5255fedb7cb2\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"83da352f57f4caa0\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"709178e1d0a7c03a\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"2b1c2b027fbc8ab5\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"62ccff787075a4e3\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"ae4880f5f804baf9\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"3c584806ee13eec3\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"f3b7e9c9dfa99de6\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"ce33bb8be2fc93a8\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"0cbe13b1f4b83089\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"29383bec3dc7e43a\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"fcaa8fbbe549aebd\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"787b53640223f81b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"1e1eed7a5c56cd8a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"2196092f52e1db0c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"7e1ea53e8376a0c7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"9f4f416790d15b48\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ace03776022b0acc\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"11e91851e49362d7\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"ec468ce99d33a0f3\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"12b8f1db0d3e6f02\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"d89afcc7350a5c80\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"2f1c7cc426f5df09\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"1254ba1847d40bbd\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"d483cf8e7c6b815b\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"35dfbdcbb207c974\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"aeee4fa36669748e\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"5817238888675475\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"446c4f0ca73192d1\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"f4924442f0e65651\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"1dbfcc6041d8e5de\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"f21ba53743afd25a\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"97a26a40dcd9e1a9\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"1d650dd15beed34c\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"6b519e4b14f6a11b\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"b975bb3bc85b52d4\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"72ba26d36fb5b79a\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"61f6b0caa909d243\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"59fe964673d70d74\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"419e94a3e75248ee\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"dd6d5275d238c237\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"02e2a84ee637a83c\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"095a29a66add1f6d\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"2808c8cec15e9208\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"426b2385e01af299\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"d2812defb1693447\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"04585e4250a40e42\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"0661bee033911fce\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e99eb3451bbd42c0\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"56cd2e25e846c91c\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"dbbb3da6d6082303\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"cc22e41e3d2a6dbf\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"6074d3fac99aeae4\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"da9fb9718964dd8b\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"6f119fba1bea658c\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"c874d3600dc40b07\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"f45450e699d4b29d\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"8eea1a93eed5b9f2\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"987dce93080e7b58\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"219223bf8e2999be\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"9665398b35ba7719\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"cb77b78c2c7097b5\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"5157fa7306f19cec\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"33385b2ab2fd7abc\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"cce3bc55c36e8aa6\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"e194e4368d75b606\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"df6d8a4bf4e9db24\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"c8f2e252ef7e4459\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"497822caeb505a86\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"79967e7d3975a636\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"b108c45864a61644\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"7c1dbd3144069eec\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"f7207ab4fb16bab7\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"87938394e2812620\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"4d762436c36e3e7c\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"61480721d1c21673\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"4ff6331e97e39bc9\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"419fcb839b81e39f\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"c8efeef7cf12b4e5\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"6c49a79f55e29110\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"3a385f5919ca503a\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"02b1aa0f8787ad72\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"8fd799d2128d03bc\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"1482cc608fa598a3\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"a3884aa9e6e2e390\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"5f6109cab3968bc5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"a610fc84dd883afd\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"efbaf14c9643b0c5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"0c6aa23374b904b5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"c39f1282323dd585\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"d918e3b91d2ce29d\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"c5c640693644fb85\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"747228b60e95f5d8\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"a517d89177366f2c\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"7d0a2e2614b45d0b\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"dabe8f7fd9876c45\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"4d18519ca72a60cf\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"303faab45e6803bb\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"43d935a39704ba67\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"05538e903cf89b89\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"cde3869e40ba6a9e\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"f998b9fa2aaec462\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"3d1e108022b5db0d\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"2de9423a9b036fcd\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"02fb6a7fcd61fafc\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"ac162c626e5fafd4\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"40e11d276dd02704\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"a32817370abf0297\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"9189db7df85cdb7d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"266c77a825d47f8a\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"c8e06078b9d8ddc7\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"7714f43140dad60a\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"fd70c79e29ef3522\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"846200a42a2c8d6e\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"216f4c20f7c0e13c\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"a4a227424f8ce820\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"d2805c25f7348afd\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"4f262126ef874339\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"b0770fa3df2f117d\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"f866d75867c78498\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"f7b68010bc811461\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"33b51b2818ecaf8c\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"2fc4190467fe690f\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"ae0770fa754dc369\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"ff0d05ab706d18a4\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"0a538f77403f1531\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"e819115dbb39420d\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"016393f7ecf436db\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"127bc2ae9660a132\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"4230909369bcaf75\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"107dc26ef837dfdb\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"ecefa2e4b8d224b6\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"dd88e2eaf22a36b4\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"5d124ee5b5374f33\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"2c20181d32410eb0\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"a30e8d539c0d2844\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"67d4e0be8d026577\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"8f97098191a661bd\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"f06a5a8f140edeef\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"552e8284c9663ff0\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"47ae1daceddb7874\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"287c75df43ff9f16\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"ce4a797c5ee4baa1\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"bcc660d1cf9a6b3b\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"424eec16f76cf331\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"717585a050e7a7da\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"27e4064def4c0800\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"5395aff746bca5b2\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"d7ee009c53d547b7\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"d39dbca158ddcfde\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"f8021d10a0ad3273\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"3ce4cff31a1d96fd\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"4758f1dc17eb08cb\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"8408ef6119abd846\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"58283fd19a404ba5\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"aae8ba9388cc2d30\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"e019c43e97cc46d1\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"72fba705b8eedc37\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"98a7f69351f7dd0e\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"23806c5b5bb0c1e6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"1ed3799962dddb3a\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"b581a17cbd13fe1c\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"07935f8022f975b0\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"2bd5ab656e5b3d8e\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"614d0451ea49dece\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"8bb5d77087b23a4a\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a152e9718578f628\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"5a8e8f700b339f0a\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"3f32385ed119075e\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"2fcf7f8602aee762\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"50ef32b48bc7e707\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"b437588011d21384\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"1eadbb3ab9f1c256\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"9f10b49a3df9e5ee\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"9d1df3498c7ff42f\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"aa094f5cbdb87aaa\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"690eba6f279da522\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"fd01ff9c972f2a85\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"9c0f21e4ad39177b\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"dc0885bb362456e1\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"559c1538a33d85f1\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"313413dad4355984\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"ad11d089972edff8\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"a76db95412e1b385\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"adcb59d690a815a6\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"b0c429698385fa14\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"cfe485f79b51d292\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"e989072b592fe7a5\",\"/knowledge-medium/src/plugins/geo/index.js\":\"ed3e9b74131be168\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"55b7186cbe241ec7\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"b25695377eee6da7\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"165bd9e2e8bb5e6c\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"cb5d6743cd345192\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"fb71a371496f962c\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"003645e5dd984e49\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"cf0015f7d151330a\",\"/knowledge-medium/src/plugins/geo/query.js\":\"1e02ba2a8d3fb83e\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"7d94c3cbb375a056\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"571b3341ee4a2b70\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"62543b99832f4e86\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"c95976e0c1ab5c6e\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"65c95958b6f879e3\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"0a994916e4c74bd6\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"72e271c2b1804ebb\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"c4dcc9639c037ec6\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"fc8dac7aa0d29d04\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"84d7323a9412d27e\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"1ecd3b794e94e8be\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"c065e1c5bde6bd16\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b050d7e63bf002e1\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"2bac023b50620463\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"7050e5e50a6ed107\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"e038d8f10190b4de\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"c903ccd42f942c88\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"c448e876b8862d9a\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"29f02f2c40355900\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"7037f87927a514d8\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"cb14b41d93614ab2\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"2f5c869289ff26a0\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"fbaf469bb33a664a\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"249deb0e8349cb1d\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"94cfdabd1bd9331a\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"09e3e1d429cbc88e\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"4b02f4f6572b9092\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"9af84d2f96d981a1\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"ef1bf35deb9e0797\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"9c142f85848b0955\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"fa4d08f2422dcc17\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"c703a581003ea7c3\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"66da87da1f22054b\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"0b3a2543de2bc501\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"328ff59508ffbea8\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"d553b714570b9a17\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"5037e923d7d3d16d\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"648a9f59f97c3000\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"f146eda48f258227\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"b5b9cfc2b15c41ed\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"21ea049a33ac4ab4\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"05474989c5f7977e\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"d1258eae1618ad50\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"7e5a0edaabb9b1b0\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"926e76046dfb9eed\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"07d6c95cb6532d1c\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"f6cf28d94e626409\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"47cd2b680eaba7fd\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"86c14d5ea6bfd245\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"3f582e0dc658c8e7\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"4ba613e601033c24\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"49067d09e969d10c\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"b9aba553fbff6d64\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"137c15e0f76edf5b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"14cb8e86624742bd\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"a27fe7aa61b3a681\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"73308df8df67498b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"fcde60fc3ed2bf93\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"204bfaedb2818242\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"c2dc270b171e99a7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"a26e70347f975f68\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"2867041cf29f9b56\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"e8b2933b86ad7803\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"32978f9a0c325ac5\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"f8dfe089751ca2ad\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6811836d1571865e\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"e37cb2c3501b9f67\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"6c2a8a2d9823c92d\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"c58f5b38ef8a5cd9\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"a07c8b9b28b53955\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"8f76d21e558c7f69\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"32768dbbc993a4a0\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"c65e6465e363a7b2\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"aed5e3cd35d454fd\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"20d7d72502dc3f54\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"dec9c9d24c7f0ae3\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"6691ae59913274b1\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"f96e9178de4e20c4\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"65d18f6d396c9ffb\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"6306f3fc549a0ae4\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"40d07b19ab635e0d\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"3c7eea5dd443b83a\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"9f7e0f3b2d6a9438\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"3ac87ae6b67012ad\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"324269414f0df3d7\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"27182df5248cb775\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"b1e0037e78261f2f\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"ad848e2f67fd504a\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"e5130c99e7e31117\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"b769588cb1913d83\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"1a986a47f73c51a0\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"34c19118a2e57108\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"8d86eae0bf4fa230\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"245b6b81923c841e\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"299361e97a0b2f81\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"539cdae06c0d6763\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"2c8fa3afa0c21753\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"608175b94a4670bb\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"949dc2b50716d371\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"a5a3ab834c6d68a0\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"3d0562b1753e47cb\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"9b8a90c25224dbd4\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"cbc9d3132f9a8653\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"7f8353865330bd15\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"5471698617a9d542\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"e8e4d030f846e159\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"2f401ec21e00cd63\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"a566f642b07d9fab\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"ff0d93352cb84ff1\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"21d198c103968f0f\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"dabffb833bbb4325\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"4d42a530803d44e9\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"9cdded76c736c223\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"f839ed83e599f2d5\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"a122579c95d4c23e\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"abbaf606499cdd82\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"ac96daedc09d0964\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"fc62ad54102daa66\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"d682769ed793a57e\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"e1ce260ffb7025b8\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"1ab20b309d0ca4c0\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"634153b4851de49e\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"cefe0102bd467eb2\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"af975f653c22a3f7\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"c0a463661c43bac6\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"1ff890eefe5ce92c\",\"/knowledge-medium/src/plugins/recents/index.js\":\"740dfe1452d33fc7\",\"/knowledge-medium/src/plugins/recents/target.js\":\"ce80580c7313abc3\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"f1f4ece404fb36e4\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"94856a475b28ffbf\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"b9763b2c5924a238\",\"/knowledge-medium/src/plugins/references/index.js\":\"474ff20071aa677f\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"3ee873810b7324cb\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"2dd42618c4a07f45\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"12133ae37177dbb7\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"c13e7ec2afca0d9a\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"ae5df10dca953a4e\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"faeef0c975ec442e\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"22e12a9a2b84625f\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"523072e9e396b21d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"92094aabbcaca7a4\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"2528c7dd34652fb0\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"4c1d667bb9a0d82a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"acffef246ad13994\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"36c230a30a02efde\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"0defc4e0b1265a86\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"a3283f3c2cfae304\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"c96bf43a49d43b30\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"7aa300d0ab9a99d0\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"2ebc2c92efc044e7\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"ed9ce36661e265ee\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"d99bceba5200c82e\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"401c3bef116116ad\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"b1ec01f63e00c178\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"9f835c49f52f81dd\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"91719d93b583482e\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"31c5306654123469\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"571ac439a323ccb2\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"48b52019a9b85df1\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"f7b3777ee7abc56a\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"ac93af330c641589\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"a2c40298e2ff81cf\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"cc4ceb760e6c60a2\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"d390be6fb45fa46b\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"a9a7cb2a3f9e55fe\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"a12171f951a1c116\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"f79e7270ea8de0ed\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"4b2e4b2bce7e9171\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"9bcbbe126788af09\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"5a0e7f51ed38470d\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"a0ffe53225718b26\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"00e6a1e17049c445\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"ac68b7c12d5faf71\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"9fc1ca72170ea917\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"5912659f10d21cbb\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"1dff5b816e17d365\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"5b02e6fce5fee2a9\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"9bf1b9d0af073654\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"17e405be1ce70ca2\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"89be5e4028259c0c\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"36c177b5511fca74\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"d7a2ad24f973bba8\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"e797d14f2b2b337d\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"5f19f4f93cb8bb20\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"90a518340d7b8932\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"0d56c74ee4452dcc\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"e82d80c24daab040\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"1c5e85b61d7c5b89\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"be65e3dd9d8d49a9\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"581b4a9dac290d7a\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"4e227c919bc85125\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"69c6817c687e309d\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"db21a13424822967\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"cbfccb32cd241b5e\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"35e6a3369e068cc6\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"55e69acb675e44f9\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"1825841a7eee9fbd\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"5e607b27b78f674f\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"e2132fa7c06fef7f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"8d4f6a804a580ddf\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"28bacadda852bf7a\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"86679b0ea83c05f3\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"71e0e91db46d99a1\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"a4b11d5f859d4bfa\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"e21e293f280e003d\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4461ab7ed7612431\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"19905d8220fac178\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"cf3b8fc287e0894c\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"99d17eac49224aac\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"b6429cb207c8fd05\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"39426ce1994776d4\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"2d3a780923252e58\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"84eacf0920a0a9aa\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"bdcb5587566018fb\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"89807a9b75e25047\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"a7bbb6f846782196\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"269908cebb697c9d\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"7bcb35939ecaef96\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"5f8ea3fdae8e16c1\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"ab1a3443781eb923\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"8ae0596a2dd5969b\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"6e370b07c3a5cfeb\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"f30478f5447230ec\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"45bb969a040d0678\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"d1b1712113787bd9\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"de4204da19d204bf\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"e1c1922d5a0e358f\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"5630b239c5aa65a8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"f29158900143c2bd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"238c981314548648\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"9e697b5fdbd4b70d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"ad8f1f3adbd2053f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"db87c24d7d03735e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"59ce97f678b9dbcd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"6e5ad21f51e1a09e\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"32cbda9c3bc22f60\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"5a2c1e74a1e7b225\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"b3e438667df6168a\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"5a61e564af0455f0\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"73a28305b7992e00\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"8350530c93e5921c\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"1a894decd5dff8e9\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"5c1115e70e947c64\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"d65cf804e9adfb2d\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"70f3d764329314ff\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"4bea65b539f2f264\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"7c4b3793694bb13f\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"177af14ec632a007\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"a0ad623dfea6db59\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"c0f967cfe48a0bff\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"24efd554dd0dc1e7\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"92ef043e7b5964aa\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"79d26c5bfef87c8b\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"13e76b879d1af38a\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"3644f84657e0fdf6\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"02183c0cd0ec0cb6\",\"/knowledge-medium/src/plugins/tables/index.js\":\"56c3dd2860a037d6\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"a31ccf345984850e\",\"/knowledge-medium/src/plugins/tables/model.js\":\"becf1cfaa9fdb07f\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"019d000e1c5c0cd1\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"8a4ac2ccd20c285e\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"0ff19e1e35cf554a\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"8c1940890776ed35\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"1f902587f7b01077\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"b2b1a63c32f1794f\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"849a10159a6888e5\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"c3442dcaa2d73668\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"65e9ddceae74dd72\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"85c920bbd8315b7e\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"6ecd88799390d8a5\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"c8c456ffece9f3ba\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"a6df8ed789bc2fd2\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"647e155c57814693\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"b5dee7384c2e09f1\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"0f0dfc26fd638ed8\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"7ea1f435052b6c07\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"b693dbf9cd4962ee\",\"/knowledge-medium/src/plugins/todo/index.js\":\"fcb276807ffb5dd9\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"f294746d82a9aa3e\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"bc32db9cbe50eb2e\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"c0b56f42714f3501\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"388bff2e7b40530d\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"dac95462eacb1071\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"df63f26c0533ae21\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"8da81def7b70313d\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"d7bceafb2630fb66\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"bfd7f6ed5cbdab70\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"3ebe9f4c15dfb407\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"3f6f72179f94d82c\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"1c2b63384c6c90f6\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"379a9434663b8a3b\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"91b9f138657ad7c2\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"1930cf54185fbc59\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"11346d953b8abf4d\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"7c40bb75a3d33a26\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"d904c1013e874e21\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"4b7791cbe49c58f3\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"926cdfe387d23b73\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"4251e2b81400ab94\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"0c5cd4c1842b216e\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"2c4a7bd6906da74f\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"9d6bf4140795ae6d\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"9c2c7ad334f59703\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"e9f13f40182fe501\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"334a5c5126c36e05\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"d8cd18975a9c2792\",\"/knowledge-medium/src/registerServiceWorker.js\":\"e7ef10d5e85ba9d2\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"f4d8b3bffdd9b063\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"bb44ea15edad29ec\",\"/knowledge-medium/src/services/authStorage.js\":\"84d94e982907b680\",\"/knowledge-medium/src/services/powersync.js\":\"8a27c09c1199ea32\",\"/knowledge-medium/src/services/supabase.js\":\"d83e6762b7a049d8\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"0939a3c8a303e8fb\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"cd0d21bdd911b79c\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"41d7b5172ebae16f\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"1f723a9a0e852900\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"3a1f5b41e3e2250e\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"efb9d78b61b63fb9\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"b65d095aeb8602df\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"994da9fbe835a2d7\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"dab754639d35cc0f\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"8512bb4568dc73d5\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"6e661590c4dfa369\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"db4107fa70a34c9b\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"b8e740630bee4bdf\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"072006d35d778178\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"e0f8abff484d1d53\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"e7c623b8a737539f\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"df9fb44de42e6923\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"ada14879b20904ea\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"42c1a08db7c9cfc8\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"7030307fbb263092\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"d934f49399d82cda\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"024b932e28e8e6ad\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"e27e202803c81cb3\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"32676874e379a804\",\"/knowledge-medium/src/shortcuts/types.js\":\"0e8e360269b073de\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"31391194414677af\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"867d4b86ec531d94\",\"/knowledge-medium/src/shortcuts/utils.js\":\"7add0db8ea6d4fed\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"b63b14e018f3e503\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"71dfc45712a853a3\",\"/knowledge-medium/src/sync/byteTransform.js\":\"28a8e0c608cda79c\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"1b42a916ab004bf4\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"b4f5be51bc5c21f2\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"7ec62cc6abef72eb\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"e92b170b8ebfe25e\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"309df269c8e910be\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"ae47ee07d2e8e9df\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"635e907f4048f4fe\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"6f61856b52c287d1\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"bf4c673992ce11c2\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"59130da9fce11c28\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"345392b2bb54d12f\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"0ba2fd2d38874935\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"b21f879d9c01b117\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"c7a696e1c68b5944\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"a0d6ac37fd81ceac\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"37382db49d6d15e1\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"33aa9d4a8ececb7f\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"a7c1a69537a974e6\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"c87b45b70d2e894b\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"07fc7cd8c3c06125\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"8fe448afdac97bc1\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"1f898749724920c4\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"f0814f23df4e3caa\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"46d863db31f825a8\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"8f6f8d80cc146bce\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"c44699564c075673\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"fb7559e035408ba3\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"b2f131a15f225464\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"d61b440992ae6f2b\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"48ba4ab631e12de7\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"4889aee6641057e8\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"aeccceac162f8144\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"b62e371d3eb18bac\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"56d41f97212e2315\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"af4c77b6793af582\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"2a95e71da8a3a165\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a25cd0aa712a8ab7\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"f6a97dbca2c39d61\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"e3454368a5e78018\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"89d8131a0aae6a85\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"145c9301bade5387\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"d54f3d5757c6535c\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"03a55a7c76c95b87\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"83f4a9ed825df02a\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"1e2f7257cb620894\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"c1e205236be021f3\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"e2739cac7b68b8f4\",\"/knowledge-medium/src/sync/transform.js\":\"30bcce9b82bb55e9\",\"/knowledge-medium/src/themeBootDefaults.js\":\"197623e33edf0cb0\",\"/knowledge-medium/src/types.js\":\"c1cca648797c89ca\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"2cf37bff827fa88a\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"0693ad2f952808ed\",\"/knowledge-medium/src/utils/array.js\":\"1bf34fc32b02e191\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"31128ef828211f86\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"7191bfd2c443109c\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"e245d6b1b47ace75\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"7a91ae95141fd6e3\",\"/knowledge-medium/src/utils/callbackSet.js\":\"61c7df34b5f31c3b\",\"/knowledge-medium/src/utils/clientId.js\":\"5b1c5a715c418973\",\"/knowledge-medium/src/utils/codemirror.js\":\"bf5584afdcc37128\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"730e254fa3e11bfa\",\"/knowledge-medium/src/utils/copy.js\":\"4f280760b824200f\",\"/knowledge-medium/src/utils/crc32.js\":\"6a21b8bfc42c0489\",\"/knowledge-medium/src/utils/dailyPage.js\":\"00f5983d6dec5124\",\"/knowledge-medium/src/utils/dbForensics.js\":\"bf326abaf9522850\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"00ba1a0254f84d66\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"8535c54f15386cfd\",\"/knowledge-medium/src/utils/dialogs.js\":\"ed2abc324d0c572e\",\"/knowledge-medium/src/utils/dom.js\":\"3f585bdff862f194\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"2df82f1ef944f987\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"3ff496b3d1579a96\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"7d444063c5ad0ae3\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"1ab3be6b089669b9\",\"/knowledge-medium/src/utils/flipSlide.js\":\"ddd2b249156675e0\",\"/knowledge-medium/src/utils/fnv1a.js\":\"f61f2ef085665fb0\",\"/knowledge-medium/src/utils/formatBytes.js\":\"88aab247a646748a\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"207ef9641d663bbf\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"cb75b74891426bcd\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"073e37a22f0c1e58\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"46467e59b55f4f0f\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"6720b1cccfb4255d\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"668ad3916a1c52a2\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"a73bcee1d6feb6d2\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"3bab402394c39cb7\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"db8d701d788096f4\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"5343e27a31d5f24e\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"f768eb6e00aa8bc9\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"90bbfda3f88415a0\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"b3cbdd75a5146d12\",\"/knowledge-medium/src/utils/markdownParser.js\":\"e03f905de2d01dfb\",\"/knowledge-medium/src/utils/memoize.js\":\"b6268691bbdee6f2\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"030f10fe4e7bec96\",\"/knowledge-medium/src/utils/nameList.js\":\"62fad9aab8f4469e\",\"/knowledge-medium/src/utils/navigation.js\":\"bb4747f6a07f411b\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"f7695f9303282f87\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"a4a816da5b0fde75\",\"/knowledge-medium/src/utils/panelClearance.js\":\"09656bf1cc43d192\",\"/knowledge-medium/src/utils/panelHistory.js\":\"0702c82c08770d36\",\"/knowledge-medium/src/utils/panelLanes.js\":\"fd1ffa112a0de80e\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"80320ed9db9b2d41\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"6b2487f88226f567\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"d81913aa3ae49794\",\"/knowledge-medium/src/utils/platform.js\":\"97926797b41d160b\",\"/knowledge-medium/src/utils/pluralize.js\":\"0e0caf1fb198d108\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"a01120bfca482165\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"94274b7781f803bc\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"f82e800b61516fa8\",\"/knowledge-medium/src/utils/react.js\":\"2850d7b7c4b9f3af\",\"/knowledge-medium/src/utils/relativeDate.js\":\"7c6f164f461e1bed\",\"/knowledge-medium/src/utils/relativeTime.js\":\"c3e69736506155a7\",\"/knowledge-medium/src/utils/renderScope.js\":\"f0f05f26015a04ff\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"26a5a2f8a87b9daa\",\"/knowledge-medium/src/utils/routing.js\":\"5847f9817553fe74\",\"/knowledge-medium/src/utils/safeMode.js\":\"f9f065bdcdca42cc\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"a8b17df7f4628040\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"edd57e46f509c195\",\"/knowledge-medium/src/utils/selection.js\":\"91c4094a084b20f1\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"be359bffc0f206c8\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"6444d5d76dff1381\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"403bb883e349f995\",\"/knowledge-medium/src/utils/state.js\":\"4cbbb7c1ae2cffc4\",\"/knowledge-medium/src/utils/string.js\":\"10d6545b2ccff18f\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"d544ee0a3abf4e6b\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"8230704bf8483884\",\"/knowledge-medium/src/utils/toast.js\":\"87f8b9ef27fb93fc\",\"/knowledge-medium/src/utils/toggleStore.js\":\"e90997949b550902\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"180a657c5c0ebb36\",\"/knowledge-medium/src/utils/userActivity.js\":\"486583640348292d\",\"/knowledge-medium/src/utils/viewTransition.js\":\"6137ee18401f30ca\",\"/knowledge-medium/src/utils/viewport.js\":\"bc9df76eb9c0a3f1\",\"/knowledge-medium/src/utils/webLock.js\":\"fd9d99725b6ef689\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"a7f64a16400d049c\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"42dce03ea1186186\",\"/knowledge-medium/src/utils/zipArchive.js\":\"c3daf20e2d7057db\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"276542c96cbf1e17\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"5eb3277ab100d2ff\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"6441788ae83a279d\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"ef89502b4000d25f\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"e51a6a4e06c268c0\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"c3257ae999a29770\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"81aaae3ca1e1f85b\",\"/knowledge-medium/src/vendor/react-dom.js\":\"c05a147caee5dad2\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"b578388b745d0f4a\",\"/knowledge-medium/src/vendor/react.js\":\"19fb37115560f95d\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

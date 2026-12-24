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
		buildId: "2d2fa48a8484-4b75f9e9",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"a6e299149e5fb8df\",\"/knowledge-medium/index.html\":\"a6e299149e5fb8df\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"a58bda12f5404960\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-BSMF1HqK.js\":\"7d6de6504bbbe398\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"b109dc24a24c4f7f\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CGav_ApD.js\":\"64e6ddff8c2ada20\",\"/knowledge-medium/chunks/FacadeVFS-DzRjLu_z.js\":\"c915d08c6eab1845\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BPFzAijU.js\":\"97d43bfd3d996fc0\",\"/knowledge-medium/chunks/MemoryVFS-BxQPnF4b.js\":\"0c2eb1b94bfd27f0\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BexwnmTO.js\":\"16afccffb87ef42a\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-Cf5tUOA9.js\":\"77e56682e6cc1948\",\"/knowledge-medium/chunks/Preview-Bd1oic-Y.js\":\"cb18a7e807ec00e6\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-B5OaI33S.js\":\"1c0823c0b638ce22\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-0gWILFw1.js\":\"f7e28e4433b28405\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-CzNjxE8v.js\":\"6d43f5b1f3705402\",\"/knowledge-medium/chunks/freezeExtensionImports-RWp3zY8I.js\":\"3ab1ebc1d82f2613\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BDenxteQ.js\":\"cced127642c92778\",\"/knowledge-medium/chunks/react-BIwZOjmX.js\":\"dd4ea55c709b87bd\",\"/knowledge-medium/chunks/react-CqFZABwd.js\":\"14d79d32eb6810b8\",\"/knowledge-medium/chunks/react-CuwbUpge.js\":\"958dd3a866d1586e\",\"/knowledge-medium/chunks/react-Dd8XyLHg.js\":\"df284018cb52c0d9\",\"/knowledge-medium/chunks/react-DimsqLZI.js\":\"eb5515b94bbae8fa\",\"/knowledge-medium/chunks/react-Djrx_Clj.js\":\"51203464b8d03d39\",\"/knowledge-medium/chunks/react-VoUG9l0J.js\":\"4cc84be499f666b9\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-vkEXpUr1.js\":\"b752b92f6953a3ee\",\"/knowledge-medium/chunks/react-dom-server.browser.production-C5dkqTeH.js\":\"62450b0322f6447d\",\"/knowledge-medium/chunks/react-dom-server.edge.production-jtAsoT6G.js\":\"e90341554bb46d59\",\"/knowledge-medium/chunks/server.browser-BjGZ2Ohu.js\":\"c67be6c6de4bc5ea\",\"/knowledge-medium/chunks/textarea-BGo9xgVb.js\":\"1dd2a7125f4ad6e1\",\"/knowledge-medium/chunks/ui-CL5yc1Ar.js\":\"0084b8c3dee55372\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"134997c32f669090\",\"/knowledge-medium/src/appUpdate.js\":\"38cbe2aa97f2008a\",\"/knowledge-medium/src/appVersion.js\":\"cf9b70b3f10a8a73\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"cf50160d8c016b13\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"fd77b0bf1d123896\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"0282ff25f8b411a5\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"605f8ab345c36c59\",\"/knowledge-medium/src/components/BlockComponent.js\":\"74a5c715dc3035d4\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"446086f786dd46fd\",\"/knowledge-medium/src/components/BlockEditor.js\":\"1ee73d3656e93646\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"6dbc98433d7031f2\",\"/knowledge-medium/src/components/BlockProperties.js\":\"b2d7ce00acf8ce41\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"edf69fac934e70b1\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"4afaaa9006bd502f\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"bfb5e3b8cd5a88bb\",\"/knowledge-medium/src/components/DividerHandle.js\":\"7bb006680019f864\",\"/knowledge-medium/src/components/DraftEditor.js\":\"2268219c9a8b3bfb\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"17ff3a81e8f29a15\",\"/knowledge-medium/src/components/GutterPill.js\":\"7289156a0667bcca\",\"/knowledge-medium/src/components/Header.js\":\"1c5da7fcab9ba4f3\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"bafea76a3a00e244\",\"/knowledge-medium/src/components/Login.js\":\"384ceb7e2a203e36\",\"/knowledge-medium/src/components/SourceReview.js\":\"073dbaec370b3cc3\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"7fbf39575df0e7da\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"de5f5bc764eefeac\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"69c54ac80c93bfcd\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"bc03f90521ecdebe\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d5dc5fdd41d06165\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"9f69f74c85da3e3d\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"350e3813a7e03eb2\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"d9c5df6cfddec0f8\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"2c8c50826181e83d\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"e4999741a8adc1d6\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"590053af4f767476\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"5cb992a04027d310\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"19e5eecc82f0cff9\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"254c123a67776cea\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"ea8e6ed94c857fd7\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"252c043b51e3ac5d\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"ae62e646120d27b7\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"a1a1d4eaf62df36c\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"01b300e10d04106a\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"8e7ea1638b706ab1\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"e256d3264be1ef9a\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"1fd5fd99dada3651\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"f7a61bc393fcc55c\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"851f17fba465fec7\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"bd2fc8fb8f9f40a2\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"2cf3647248fce36c\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"e6b5c59aa0e25ac2\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"c49a6620716b002a\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"29aedff0e088f98c\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"1d810e0938850e37\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"5ef4f75654c3d563\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"0d1e61a041b74f17\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"0ec570efe71567af\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"ac37661a16dfbf00\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"80806c8c830dfb5e\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"81ec060844acaddc\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"b60e838b2b978574\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"6c0898bb38effcba\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"41b31d9fcf018509\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"61824483f9adb491\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"987196c42a16e4ab\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"3c74905c287ed9ce\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"f7a7e60034fe7d31\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"0815e7f311f61103\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"519c81d3a6d240c9\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"95ded7701e632c38\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"bd801c74d22f537a\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"9df93287cc993e83\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"0810805eb63d0efd\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"7df1cabdfd1994a7\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"cd7a8a40435fc972\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"a19093d6ab5bc8d0\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"48cce8206ffa10ef\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"281fb167542b3a61\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"d1b7938688ecae62\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"fd8a6ce1ecddeeab\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"451e36cefddc3f4a\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"a3aa232d0624fec9\",\"/knowledge-medium/src/components/ui/button.js\":\"84a326c61e6ae966\",\"/knowledge-medium/src/components/ui/card.js\":\"1fe4b3904e6b9048\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"d972f907292633c3\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"ae9c1b8afa2cfafc\",\"/knowledge-medium/src/components/ui/command.js\":\"43235181fe0ec666\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"b24f497dc5d87811\",\"/knowledge-medium/src/components/ui/dialog.js\":\"88af5a192e6dc98f\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"e40ec557e99646fb\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"34a5fe1266312d87\",\"/knowledge-medium/src/components/ui/index.js\":\"f0aec2486c0b6a2f\",\"/knowledge-medium/src/components/ui/input.js\":\"775ba545c9fcff61\",\"/knowledge-medium/src/components/ui/kbd.js\":\"6ebc6f47939d6058\",\"/knowledge-medium/src/components/ui/label.js\":\"f12c897e8c178822\",\"/knowledge-medium/src/components/ui/textarea.js\":\"bad21c772cdd1c30\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"4dc2c511eaa0beef\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"e2c87cfedee237c5\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"3ff35fe318bd0a76\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"f9503c1c000a2654\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"17581a3e66e2fb5f\",\"/knowledge-medium/src/components/util/error.js\":\"244b266d1691d8c6\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"3488a32dd6f47122\",\"/knowledge-medium/src/components/util/suspense.js\":\"9a5f9ade5677a20b\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"f3e11810f6d57e73\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"c54a1a1102fe5c86\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"615af40cfa4d22a4\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"15c293aa4f8021bc\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"97f317fb52c48aba\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"125f6e54b943479c\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"684aa08af9de67e7\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"8533e9eb19e216f8\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"02a28515517990d1\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"dc7926fb34a25c7a\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"26ebf4cb699935ad\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"e4cb328ba29fafde\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"e31db410768e567c\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"858b4d7be33b3d75\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"ff29eeaedd38956f\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"7853e48707b6a4f7\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"b3ac420604416f37\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"2c596c7eb8b8fae5\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"eb44e24c7635c7c5\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"e34e7593c88cec5e\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"f4c5cebe6def2ff2\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"5a5eab9075dd97b4\",\"/knowledge-medium/src/context/block.js\":\"412f88604f87623b\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"105bbe037b89dcd7\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"4a5de841b3478f87\",\"/knowledge-medium/src/context/repo.js\":\"6a9798a457bce175\",\"/knowledge-medium/src/data/aliasClaim.js\":\"133f5554dab3c0b8\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"69995b8e0a12a3a6\",\"/knowledge-medium/src/data/api/blockData.js\":\"710b3046d403506b\",\"/knowledge-medium/src/data/api/blockType.js\":\"5fd29b1e76a69866\",\"/knowledge-medium/src/data/api/changeScope.js\":\"d09c7fe2736a662d\",\"/knowledge-medium/src/data/api/codecs.js\":\"8d92b19b5d7069f8\",\"/knowledge-medium/src/data/api/derivedData.js\":\"93248b2342d05785\",\"/knowledge-medium/src/data/api/errors.js\":\"d54b5d9b897321b1\",\"/knowledge-medium/src/data/api/events.js\":\"514e622ead76b05a\",\"/knowledge-medium/src/data/api/handle.js\":\"7b94caa89c01a14d\",\"/knowledge-medium/src/data/api/index.js\":\"8a5835cf446f9533\",\"/knowledge-medium/src/data/api/mutator.js\":\"548deeb858b5f806\",\"/knowledge-medium/src/data/api/processor.js\":\"57e454fdd4aaeebe\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"10382c1ff7144cee\",\"/knowledge-medium/src/data/api/query.js\":\"4c8a585fd7f4b622\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"de8355a389c17700\",\"/knowledge-medium/src/data/api/schema.js\":\"7b94caa89c01a14d\",\"/knowledge-medium/src/data/api/tx.js\":\"7b94caa89c01a14d\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"b5438cc1f1ab1406\",\"/knowledge-medium/src/data/api/user.js\":\"9abbc6bbf6210f07\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"593e74dd4409fc43\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"401059a1d4ad3f1d\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"5e4eda5f7918db65\",\"/knowledge-medium/src/data/block.js\":\"d512230282e11204\",\"/knowledge-medium/src/data/blockCache.js\":\"717c0f4c08a0e193\",\"/knowledge-medium/src/data/blockId.js\":\"89f62ec5960659ef\",\"/knowledge-medium/src/data/blockLiveness.js\":\"209f0b73231482cd\",\"/knowledge-medium/src/data/blockMerge.js\":\"d947604fb43d1dff\",\"/knowledge-medium/src/data/blockSchema.js\":\"74f9a5d05d5c5204\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"b01ff2a6f80ab7da\",\"/knowledge-medium/src/data/blockTypes.js\":\"7e49cf13b468f5a7\",\"/knowledge-medium/src/data/childrenView.js\":\"a878bc69a2c79440\",\"/knowledge-medium/src/data/clientContext.js\":\"7122e1c1da4eb5bd\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"85db4a7a2e49cb88\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"1749437c78414bcf\",\"/knowledge-medium/src/data/derivedIds.js\":\"0d7f667692780a69\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"f0d19e50a00c832c\",\"/knowledge-medium/src/data/facetBridge.js\":\"507bd4daae520a9d\",\"/knowledge-medium/src/data/facets.js\":\"c4cb448e322a6628\",\"/knowledge-medium/src/data/globalState.js\":\"0e7362beec15639a\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"5aa72f3a4b80c3f3\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"b727555ff49cfbf7\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"2dfc818c3dbccd6b\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"7ad0ea9e3fdc6f48\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"3a5368595e902944\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"9f611f1238b47042\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"1d9c60d91be4f452\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"ebfae17bfd27942e\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"5526b1babc0ae9d0\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"b10cd3e276873748\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"4ffd33fcc16d3794\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"07ab0cf4b62c61b5\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"32f397332cedb87a\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"66de06d697d2984b\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"aa07dd278956ab90\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"75754391afdca382\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"e20ce01247de287c\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"4910ac6c5a17ce12\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"9f8fa6658329c097\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"23d84bec5e53a784\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"630ab821312eb763\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"a4dc7e41090388e9\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"b1c97947cca9b674\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"229b577f1cc908e2\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"e8b4900294bd036c\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"e4ca1085691bccee\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"9f23737762031f51\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"a192f48d01a6af3e\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"3bd0485bceee8b94\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"c5316d73ecf94c93\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"e7617da20b96ea43\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"c90da462c399993a\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"f90f68dd083709f3\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"7d2396fb9692cfed\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"2b924a5c888b2b8d\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"3b1d728fb17df1c8\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"19f585364caf4bec\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"36fcea0aee1cf9bc\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"8dcc517d6388c66f\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"186fb3af2df709fb\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"62235f8a4710b59c\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"264b100b1d598e52\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"21b05b788a82018f\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"756167aded5d56a9\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"7ac750896dcc5828\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"734fe6df7df5e329\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"cd270617ff498c5c\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"9e5156001eeff4f8\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"4ceaca43c4aff091\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"06fb41c66bc4cc86\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"381a40ab485b7e28\",\"/knowledge-medium/src/data/invalidation.js\":\"b47dc828efc4757d\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"57819fed40c1fc21\",\"/knowledge-medium/src/data/kernelPage.js\":\"0829bc0edb698088\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"e807b1143f6d4d0d\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"5d269bb72f2c8c11\",\"/knowledge-medium/src/data/localDbStorage.js\":\"1fde9da242c520b4\",\"/knowledge-medium/src/data/localDbVfs.js\":\"5b67af86cb6f4508\",\"/knowledge-medium/src/data/localSchema.js\":\"8d42800e45196bb1\",\"/knowledge-medium/src/data/maintenance.js\":\"bf62c35d70a4789f\",\"/knowledge-medium/src/data/mergeProperties.js\":\"b54816e608caa0f5\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"f3ec2421895cd4c5\",\"/knowledge-medium/src/data/migrationsPage.js\":\"64e92e2b21d87215\",\"/knowledge-medium/src/data/mutators.js\":\"88143a3273cbbac6\",\"/knowledge-medium/src/data/orderKey.js\":\"dd1b69e23151d957\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"01915cf90dfdf130\",\"/knowledge-medium/src/data/outlineSurface.js\":\"41a18b86aba9bea2\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"d791d57ee712569e\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"7de8ff11b704de02\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"9ce3417eb17da6a0\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"592696bed411b94d\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"83e0c5e28e5c9a99\",\"/knowledge-medium/src/data/properties.js\":\"b3b2ef78fe3b3c09\",\"/knowledge-medium/src/data/propertiesPage.js\":\"ccef1577ccd03769\",\"/knowledge-medium/src/data/propertyChildren.js\":\"5c8572030c89f9c2\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"c54ea915f8be9718\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"372dab94185a0e74\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"250aa44f54a61e1f\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"87998694744c78e4\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"53163980afa59c4b\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"4bd7749615e39a47\",\"/knowledge-medium/src/data/propertySeeds.js\":\"91ec5cbf0637e84c\",\"/knowledge-medium/src/data/recentsPage.js\":\"cb621add732629a5\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"2c28213b1f1de498\",\"/knowledge-medium/src/data/referenceBlock.js\":\"3c97e68a98f51c95\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"6bcb4664f0807a89\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"0526a04196e23835\",\"/knowledge-medium/src/data/repo.js\":\"f81ce8eda369b311\",\"/knowledge-medium/src/data/repoProvider.js\":\"b601995664c104e5\",\"/knowledge-medium/src/data/rowProperty.js\":\"5f4bc62e0c5c1fa2\",\"/knowledge-medium/src/data/searchFilter.js\":\"f24d9a28b801de02\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"f727ed1a5445ab57\",\"/knowledge-medium/src/data/stateBlocks.js\":\"7808907da207e530\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"39b7512f499a14dc\",\"/knowledge-medium/src/data/structuralInsert.js\":\"a7c10d81c64d23c7\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"d3041487057243e6\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"acfe8f744ae856ee\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"b8680ebb443dcb2f\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"0fd7281775a8dec0\",\"/knowledge-medium/src/data/targets.js\":\"2ee57c7decb93f6c\",\"/knowledge-medium/src/data/typeColors.js\":\"b8ed177d22551d48\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"79aead57df899b54\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"f7e230d71ae6008a\",\"/knowledge-medium/src/data/typeExtraction.js\":\"46c3816378aff86f\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"5458e1de01f471f2\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"1bc5694b3b5f3268\",\"/knowledge-medium/src/data/typeSeeds.js\":\"c46790f254cf9924\",\"/knowledge-medium/src/data/typeTagger.js\":\"310d5149d2f1b2e2\",\"/knowledge-medium/src/data/typedRecords.js\":\"a90066ce6247bba1\",\"/knowledge-medium/src/data/typesPage.js\":\"1d37f13ac8ec9ccc\",\"/knowledge-medium/src/data/userPrefs.js\":\"9d99c836db398ff0\",\"/knowledge-medium/src/data/userSchemasService.js\":\"05200066a4defe4f\",\"/knowledge-medium/src/data/userTypesService.js\":\"94e312075b9e1e78\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"e293ffbd89668a27\",\"/knowledge-medium/src/data/visibleChildren.js\":\"a420918c1c1101f3\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"94c3f8f4e750729c\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"da34dd24a0b9b18e\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"d59c656b1e1c55d4\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"658b430ea492de73\",\"/knowledge-medium/src/data/workspaces.js\":\"ce78d422dee3c255\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"a8d78a99277f5306\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"181d86c1b892f1d4\",\"/knowledge-medium/src/editor/atTrigger.js\":\"d4d752671f2d8ceb\",\"/knowledge-medium/src/editor/autocomplete.js\":\"9a90aac83b368409\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"49e0a90ba0f3b054\",\"/knowledge-medium/src/editor/contentFlush.js\":\"074079678143aece\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"0542a53bfd95d36b\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"7e1f0487ccef1c54\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"13457787c6620e84\",\"/knowledge-medium/src/editor/insertImage.js\":\"5c053bd0c4b218ac\",\"/knowledge-medium/src/editor/openReference.js\":\"61b6bc23e3d7343d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"7af610e78f705d74\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"22f6cdee39ff7b0b\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"493fe948e4532c66\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"28ae0d5dae93c2b4\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"de8beebd22b6c8f3\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"6917e98bd25d9d33\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"2ef79a4be5caa3f4\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"c0c43e284f6050a7\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"0e1039eda015194a\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"4f60be2b2c74ae9d\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"86d6be964541c9b3\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"4ce0924953c4e867\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"ee83cb9e74ed1578\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"4fe3abf709ddc164\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"c8cf5cbecf0df8b3\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"382c9960f55947c8\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"c079109f6cb317c2\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"d240a8fc87427b4c\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"276ba787f1024cfc\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"b6f7b107c9a0be70\",\"/knowledge-medium/src/extensions/core.js\":\"0b937fced1cde6b8\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"eb1e67502d70b7a4\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"c43560f193637b10\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"758c93b51f2cd98f\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"efe48f62b998bc80\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"0daf233d8f014ff1\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"41b47651f26183b0\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"71e7983e15ef6e6a\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"18bdcf87338e3dbe\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"63bc49ef4e1078ec\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"4f525a3332f4f47a\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"915d311ac288e02e\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"e9c364f930392046\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"8ed6fc1c3a7251f4\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"2b8f5118529d7579\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"4f585e7573b8d66e\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"702a401bb5ca9e20\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"5fca0447e271cc51\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"52f2f63dce73db8f\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"0ab1dbedf0d3581f\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"595d0bca3245c656\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"f29c94f4fcfd9fce\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"9028fb13f26fc291\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"c4651e287924a528\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"6238e06ccae7934e\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"a093b3cc6075d212\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"df9a5a0f2412030e\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"aa0d64cfbb79fa50\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"4ee9e30f0ad301b0\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"ceedcee396c70089\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"ac8205b9b2a3ebdc\",\"/knowledge-medium/src/facets/facet.js\":\"ba5428c5fe1cf0d5\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"dd03f5376154f3cd\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"837a653392dc47e8\",\"/knowledge-medium/src/facets/togglable.js\":\"b34edf600351462c\",\"/knowledge-medium/src/facets/variantFacet.js\":\"c5bccc849c4400ca\",\"/knowledge-medium/src/facets/verbFacet.js\":\"5cbb795de962a01d\",\"/knowledge-medium/src/hooks/block.js\":\"31bdc902e7b755bc\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"8f2f7a0f51abac7d\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"004886793658449d\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"819777700cfafee2\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"4a0ce061c0c30fb6\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"f28732622e2a0271\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"896f31d0a8755866\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"1f80c5ac73883f70\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"f82d8af45705b2d4\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"4b7f4ed5f411d7f9\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"e9f2fe907dc6712e\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"83a96240f6f6f40c\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"adbf39cc782e889b\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"37c16825527dbcdc\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"9c719f6ce313435b\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"914fb2bcffafc2fe\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"45d07136652649e5\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"4ca8f659e1d0b667\",\"/knowledge-medium/src/lib/utils.js\":\"23e99920dfd8ea3f\",\"/knowledge-medium/src/main.js\":\"8841efd58cdca507\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"2971c2fd40d87793\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"ea507d0ba912b135\",\"/knowledge-medium/src/markdown/context.js\":\"dfc8530fb46ee5c7\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"b591897f7b667eca\",\"/knowledge-medium/src/markdown/extensions.js\":\"47f9ea16534a7eac\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"d595129b4362304b\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"19cd2ea67766844e\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"4f48ee3a0ff311bd\",\"/knowledge-medium/src/minimal-editor.js\":\"e74691a1855e5d52\",\"/knowledge-medium/src/paste/armedCut.js\":\"2cde7fb17a0f2bca\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"1a715bea6b27bc3d\",\"/knowledge-medium/src/paste/clipboard.js\":\"9cbee8a92971812e\",\"/knowledge-medium/src/paste/decision.js\":\"a49610d9349520ae\",\"/knowledge-medium/src/paste/operations.js\":\"a4fd8bff042ba928\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"59bc852e330af715\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"edf7d41ef687c2b9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"0ef97827c29989b8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"ed9cb7f439666919\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"e23da63f60a9edf1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"b5acc2ef38c58e05\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"e7bdf0e645d6cead\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"89bf930b5b857d41\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"c6aa9ec221d92cbc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"02ec4addd7277ecb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"1b0de6d3b8d874fe\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"98668d8371726f3a\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"220783b9647c9145\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"cb823bd3d156bbe3\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"356c7f0d5acc56d0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"6f92b358154a52c3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"16466465b018ea02\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"ed643a3d7638569e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"d4f24e01b300433e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"fc874d056959762c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"a9410570cdb23d9a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"96cb87423f149587\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"7a7ae908e83e289f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"3ca16859233dabf1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"cb34972fe8cf0c80\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"7d53ab9b1c4f4615\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e88af94dce265c61\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"8d94bcc76872d1e4\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"e97135beda3b8c3e\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"5e331180a936124c\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"ba064e29153968a0\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"4026a7893ffb922b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"3b9386f64e9a589e\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"9f658697091c6591\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"07a67ad9f2e8fb73\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"9a660b1dcdcb02ea\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"1d16008ae1935dcc\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"6cdfd5d0558a6beb\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"6c7c8bedcce520c1\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"42ec31a134fa0edb\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"72f66a0edbec9195\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"cab93e0f96886ddb\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"982fb1b6a2f1918b\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"a1ce17ebf9fc78d8\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"9a4de7933200c743\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"37212b2fc0966aaa\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"0733b65edd69a7cf\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"ebdfb50435f3c949\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"392ee3bd909ed7a4\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"8e45a147b03bc63b\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"f9794fbd60f09d30\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"bb0cf941fbeb9d7d\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"199869d58d822785\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"9aaa8cd873b9f0ae\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"b945be8758dcc4d9\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"2c44743e73e08257\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"3647994446e1331d\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"066dac21979c38b6\",\"/knowledge-medium/src/plugins/alias/index.js\":\"11e08f7172fc25f4\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"d1faaeb7acd598aa\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"9234490989209809\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"18411bfc2183114f\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"c8bba8fe5f0c19cc\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"3dfa658d0dfe8ce6\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"3bfcbf279a68062d\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"ef5dac34e9638470\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"e2a8fd3791a2a868\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"3bddb012e91454a0\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"9dec9ab3076bb804\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"abf45089cd9e44e0\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"fad0d34704c5b012\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"23a4ba58d1cdbae7\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"069f703e634ea653\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"4a75870ba42ed4f6\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"3ccf423a6ac95e1e\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"63d6428120208751\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"184300ca4952d8df\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"a3ac608a5f3ec011\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"76eb0c6686e75b9d\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"407193f774989b7f\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"51f45fce2a632b06\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"2715e23d5a6030af\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"014aad73c932032a\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"af935e81857741ff\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"99dfe88d0d0bd2b7\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"3d49b23f5171ebeb\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"9ef4e4d3901520d0\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"8a5829de6d741c30\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"42760074851d0720\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"92aaaa233ef35caf\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"7eb44c2ae32a045c\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"d86377246a688f78\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"1c172a8515402236\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"6b27bba3439b7009\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"9dd19dd3b02e4315\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"601cadb950c7c6cf\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"197d38e06e624503\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"0843e4848ff88801\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"4a7679f4eafc405c\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"7352f0c426da4fe4\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"a4268665e03e190b\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"92f12c593e3354d7\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"cce768332fa02a79\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"f69b5113284f8ad8\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"eebbbee990bd8fc4\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"81ab20d67408437f\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"5946f8737e889481\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"505c4c2d6cee8a0e\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"f29fc45ed2bdc8d4\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"1d75bce7ea37c8f5\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"2e07308e2cd25607\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"971b1102ea6f9de5\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"6639bbe0e56590d5\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"bc6cead8028c3430\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"888556fb37b4617a\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"5c39e01258e3fb0d\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"4caea56ab943cd8d\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"e89b078bd3a4fd52\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"860d979e137f47a2\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"151fd8a2da2103ed\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"8e01c0a36099c5e7\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"3ae19e3e000d0409\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"f4f852ed1a9a11d9\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"a975dbe2638088c2\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"e304291d320e40cc\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"241041eb6552cc0b\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"ac3dddf9c249477d\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"93796377d8a1f43d\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"1453bbe900ebdc36\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"f2a45604348c2d0f\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"1d3e136633a0544f\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"a4375b6126cd6738\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"915b1cf0758f6d53\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"761e8609fa49166f\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"97fd6094051ec926\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"d98781b632585821\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"bf6744118e539726\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"c194c06ef73894ba\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"81868c54f7b6784d\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"f3988a2cfb1aa4c0\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"df7f0e834d522428\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"440a4855383e0b61\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"325b82ab6d97f747\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"a9e239370351376c\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"140a33c129b19356\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"7e3c9e31df125eae\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"1c3df3cf93a28138\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"c5a0b847ca93fe6a\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"09afda2582b9dba8\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"244f60a425fe6314\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"ab9dc80bf9f54143\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"57c97554af68fa53\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"29a7bb97baa62ba5\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"f095449d5e53924a\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"f126cd3a6fb9ebab\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"8c3ce8bc9898580c\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"bc3b1c27814059e5\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"eb81f5dc67731d3c\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"7febb32bab3c5154\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"6ba60700e51840ce\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"dacd30e664e7b1bb\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"c779a382282a8faa\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"a9e394322fc9964d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"abb9857887ab241a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"b4c13d0b9779acb2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"0da55f8e6eddfecd\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"c10794ddc758e0cb\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"c719606bdc7e8db3\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"261e5d4ceff0e1cb\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"793a1ac151cc624e\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"f4ab5356d3b0a2c5\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"f11ac323253d8ccf\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"7257beb139dbae55\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"aa4e16d8b270884e\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e33c4126c3be0ba3\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"2f1a8c8c3844d83c\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"a9fe16c05dc8fcba\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"5409b0181976c35a\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"45262981e1f749f4\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"1f4ab60ff623d942\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"cae836c2003f8fa2\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"d53b2d0c7b31db94\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"04e2a5e5b1e42967\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"469f76d2101bc1fa\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"47d17e8caf43cd6a\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"eeef5cb4e07a3628\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"300e2d9a4e58da26\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"b524eba3be992480\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"75cbfe85012cb0a5\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"2cac11141d9f0ff0\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"7ff28a42da660b2e\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"efb53249698da35f\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"754f888986dd71d8\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"3539cdb02d1626dd\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"c4e5dfd77941b0d9\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"504976558fc2eb5e\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"4b2841c5e065a438\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"7bae4f178f46f399\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"606de4567f2ef98c\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"46c9880977de3726\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"8bd2537e2f2bf941\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"497b5c73095eefa4\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"ba97e3817a566f6c\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"b758ff4a26520220\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"8f45136f41b23bf6\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"e04343bcf4545748\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"672f155005a71131\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"912ddfd9f430bb93\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"af071220937e467a\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"320f497720ecd44d\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"5fce141b30d71382\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"577ff3148ad83715\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"d9146cb8a181bd52\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"aa4bb3b16cf41aa9\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"2a8c20cde3b8a280\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"703492db1fdd62d3\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"caf53dbe3c4ea0c2\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"60c291ab08bb73da\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"7cabaee5cfc0f410\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"47d45871d37205ee\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"bd3bfaed0c73e9d1\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"d0459aba5c754ce0\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"13768b13b7988a96\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"f757721b48ebecb1\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"708146e30965384a\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"befe3c1180262631\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"c6ae83b2483f1b7f\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"5c266aa0a591c942\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"5feff87441d5480c\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"e3040bfd4c686f8d\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"9ff837a43e550a6c\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"67ac77c3de3ba253\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"553b52cbc215d350\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"c1f9ddd71f768b30\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"af84bb7ac3ca378a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"993fa0571f8fad58\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"21024ad96b130239\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"84b831095b586a0c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"df22070e29a3267f\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"6ded56bf514c71ad\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"09f49651a489dde9\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"57e82ceb2c449432\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"1b0d7bd035cd81e6\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"171dbace977368c0\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"8d93cd6b1ef16042\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"5152eba143c84393\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"e95594db429c9fc9\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"1c541d7039e82159\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"d565b11de21958c0\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"5a5e9667f7bb27ad\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"84a51493531c1edb\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"584fb8ce6286d67c\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"faed0f38f0857d6a\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"c97acf873369c2fe\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"5f390277b23a99bc\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"4ca3c34e56b8af1e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"ab39f5bb14f22c43\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"9a6868e86a5271c9\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"4d63cb3b8c313777\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"9115b1383dc7fb42\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"8603b42bfebe7eab\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"dda37f1429734ac4\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"259b90df7615e502\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"8740ff8a2239389a\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"905bf228e2d08964\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"82fa3cb0dde69012\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"aa570b40663b2629\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"70cdb7e09f118a95\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"a7a59be088e852df\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"a348b3d6e1646a08\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"1ba7613883238683\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5525bc9c756a7b59\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"19da907962795421\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"b68df286c4b4574e\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"d999ab13488a0670\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"98a8beda2144ada7\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"b1f49421fe59fab2\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"6e1a333e25a70a9f\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"86594fb86eeee68b\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"ecb74ec1cbef9303\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"f1810d53d8479029\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"a7d4a9c9439e6d08\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"9f09066afb3de777\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"f8042972585830cf\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"fe40073fa7976e9c\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"1407d55eff8eb4de\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"67a5852fd3da1269\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"3ce441a77c501376\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"8ea599cae5becb84\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"74197a7870c8485d\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"d7ce2b7a50ea0495\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"c0115c712cc41d58\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"3cb76f4dd98d574e\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"9e16fe26e18d391b\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"4d6e34330dda597c\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"2d948799feeb2974\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"7b5c33b71b69ed75\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"92d68a5061113cd2\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"f61c2cf51fcd7713\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"b179717e61f8587b\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"9be00b9d08414794\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"0306020a6b46ee42\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"41abcb2583a70b50\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"73a7ad979d6d7a6f\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"9d8b318118dded98\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"30f4c5b9eff6d872\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"553df3d7faac6118\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"d993da87cb6f8d81\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"e36067f994ab1b41\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"ff53fad53a0257e7\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"616059003f715ac1\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"6ceb4ada7be53e2d\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"87346578129fbed9\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"e6d496ca65addc49\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"1ae621b002b1b31b\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"59e62d4b19728ad5\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"bc5d2786b890936a\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7302c642553a968d\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"a885b46b3a0480ad\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"52514373aedee2fa\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"a34322f5d191a8e9\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"23a1b0668e9f2fa3\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"a93993b26ca5b274\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"f0639110d2426210\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"b76137cf4c01a3e2\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"a799c30c5dc06fe0\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"e7fdc7da3c82ac23\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"0d6a08e5c449fc01\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"6e11f719385d6548\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"477fbfd204c11fe6\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"68726bd8c1331b1f\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"fb397e7353b6b7b0\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"bd69812afc4a1574\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"8c312244a7b73680\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"ff8cf7e460212710\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"9f22cfc0ad971f83\",\"/knowledge-medium/src/plugins/geo/index.js\":\"f39a4f8e2146da57\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"1c07600c8f7c860a\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"ea97afd6d41bb3e6\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"2c519f20b02f68e8\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"9fc5c05cc908aee8\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"9163586552fa3e89\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"237ebb636086e6b0\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"c53d2453bc04f262\",\"/knowledge-medium/src/plugins/geo/query.js\":\"7ffbe5eb3ff1e339\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"5d7c1157bdde7036\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"a4e86f2a0729afe4\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"8c3400c13dd64619\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"01319fc6c2f69c7c\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"bdcf2608de11b668\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"77b133bf3358f0c4\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"53591dee6b590d6b\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"fd1bf999b8d19214\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"02d034d00268b90a\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"b493f4fdbbccfb68\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"d6c9d495228966fb\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"6f626cc0680c6380\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"39faba080cf74e14\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"9e10ab1a7273971d\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"e31893ba0031f243\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"520a4a4309887cb6\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"51b037fc8f1ae19c\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"291286cad91f7557\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"aa7f80d197b6ef65\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"903cdbef3b398985\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"5f89f4c85c583c6d\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"222397ae2cf23340\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"2de47a138cd2a500\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"6cd56d930eb71e34\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"be171fdc0771cc49\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"e938ab3cb851c5a8\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"fc98c82ad9fba29e\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"62cf1b74df995fc2\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"1336cc97201f9ccf\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"0b9167d94b0e08ea\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"1eb5d5a3acb916a1\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"7ea77fa062af82db\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"34b0f8afaee0a9aa\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"0764a11a4532db51\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"08d276a5a926428a\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"4263af638b57760f\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"9671ffb8c151a9b7\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"69249b98d84a052b\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"07da86170b566867\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"de894d787d7b43ec\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"f7276bd60e63afd0\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"85f7b5a87c3abc68\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"2f8b2af29d750c14\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"0843e92675c40683\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"936f2f64c3c1998c\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"a5baa267426a7b84\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"072a844ce479057d\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"a477eaa16acecad7\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"a6b006587c4f569a\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"e28f640de61cc16e\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"deceb86b3c4c210c\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"b240ffa07f7dca4a\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"fde512848d83ad32\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"d5df50dc42727069\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"585d20fe35e530d1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"e319411f942157ca\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"865b5a7732bec10a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"060508236f44a8d7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"94747dafc9015c46\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"9c8c630a79d984f2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"e7b5cc14fe98012d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"183ccd8790a98f6a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"192643d6fc683737\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"aeb596ec44b8360c\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"da7373e644fa7597\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"c31808dffb5cf35b\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"f3efe5e2af84b25b\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"ae97e25389c89fc8\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"86e7e8651d0f3b8f\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"4467919413933cd1\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"f413353e87364d34\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"d7a3d6d4e0296c45\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"59998cd21d1bba89\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"efa3c51e7f1a9cf1\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"a9495e9b31cd4b12\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"12dbfb9b9cf36b87\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"b3c5af4b891cfa50\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"7ec536c8b828f4b5\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"71a217bd8e2827b0\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"f4f379fb49b09068\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"bc96cec1a1ddb0db\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"5ecd8bb953ba5c9e\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"2a155fd4eed309a0\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"b4e4e456e85a8b93\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"6a9a810080a35526\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"3d85ded725a47ccd\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"3e2bc3d02ca74b4e\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"724b0653060002cb\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"45253fca0ff7adbc\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"5a89814a246d01a5\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"4a5ed0c2d0cb1db1\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"cc700ba4eb9b55cc\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"6619051a3e6f5320\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"afa53d1d21cb1448\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"663cf05f223e8f6b\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"c60b4a64e51e99a3\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"57203fbd4e63aa0b\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"9b27990d5c6d5090\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"01398d66f882469a\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"aa305fdc0dc2acc9\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"e0638e3e3cb3ab75\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"618782c758fdaae3\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"13550b4ee0081576\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"faad1bf66d111722\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"0cec78bf796d430e\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"9556c0406f948104\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"6ea991d5ffd7c2bd\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"57caa3b1ef0f9fff\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"6c7e89ab5f64d195\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"556abed3f835feb0\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"0ddf41e8b6cf811a\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"b47303cafa06c3ee\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"52867ea05308df2e\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"3c96781de2016e14\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"bd79acff57087176\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"c6561d8d3be0dfab\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"0905cd110541a30c\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"935d5aca03d7272f\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"7b4fddee34431cf6\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"f72ef20050c5f0de\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"826fdd98f58ee42c\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"369dcf4f3001b74e\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"65310cd0150707af\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"18455b60650092e1\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"f2b03b184b739ba1\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"1df34c6e453a1d97\",\"/knowledge-medium/src/plugins/recents/index.js\":\"056e0caf51805204\",\"/knowledge-medium/src/plugins/recents/target.js\":\"831b8fca06adb6a1\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"e71df0f2c4a8ed57\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"7f701a0a86dd731d\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"714c3f8cdd1ed7dd\",\"/knowledge-medium/src/plugins/references/index.js\":\"0536d9b0f5d0509b\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"c50bf8a647b808ea\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"4d8d1f9f49701507\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"960f10a43e3b4906\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"d6fadbe4bd078092\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"03a08b7d1710136a\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"822b54ece3c1b908\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"d52c72902d4df633\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"2d7b74230c434001\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"3e9f75d2649adc74\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"bca87e2518a86a6b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"56e7263403cf1cd0\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"aab08536618ac706\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"893f004aa96b41fc\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"7467531fdc001795\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"9e5b79953841205f\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"ea7684c932176c31\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"6396ce11dd016851\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"f7111e2209dfb7a3\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"c4b1cf027d13f218\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"14cf9171fb2bad8e\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"1b1265ec4eb824b5\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"9b7162296e06c8e6\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"ac19e96522457067\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"4c9a30f8492b1f98\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"557bbba93205aa61\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"7cc28e215d9be3aa\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"dad5eed7919d8863\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"7fc4e13896cf146c\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"cf2e7bee6c1cb92f\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"342e1927435d2d35\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"4122a3ca4e264909\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"f68129d1f011b132\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"1d40e2db1b00d9ec\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"501f3e89880f22ea\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"26556ef17ef8967a\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"b03bc288b39500f1\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"cdd03f77cd87a21c\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"49a56d3ceac2e20a\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"24cca33fee8c7381\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"e2910382c3907987\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"8a7bd83876bf9003\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"961963cac34b7a17\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"7763e609d5b45bb0\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"3a75e2f5c8e7cb3e\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"d9939e6de17a40f1\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"5b513f65e95494a3\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"caf1c10b142af5f5\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"764ad7aab29ba8ec\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"b4337730c6f09115\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"0b4ee0ae2bce690c\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"9c570ad1587ab518\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"cbb865f57f176281\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"0415248aba0dfa64\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"eaf21f0e8398e2a3\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"e3721502603f0cfe\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"ce5ab66aa447a7d8\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"33a2e22d2f2e2c60\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"651d06f0cdc7eff3\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"0c07be018ed01023\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"9a4633297e2d3e7a\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"efbd66371306e1c5\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"aeed4db469f329ea\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"ef17305ce1bfa4fa\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"4f0216b5137fbcff\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"d76237a5969b5459\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"3d29066a86a72b0f\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"c57bf3efbe39802f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"923dfcb9564bbf91\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"d051cae3b4e9e18d\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"dd8f05875f7acaad\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"2ce8f5d640ad5c39\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"6c3789d5728c12c9\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"2699ad2f544c8701\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"20189d9b959742e2\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"95e74cc8a774850d\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"efb4d768ae1f58f3\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"bd5bb91d104797b5\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"83c5a028851d4d7d\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"442896a25b40ddd4\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"2131e248ba8ced3e\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"f8183b7731df8347\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"be802e4e52c93646\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"34e19eadb3a5aa25\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"5d7359c7df59ff4d\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"a04b0f2517989d3d\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"7b3a4bc81d63abbe\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"7b02191e0c59b876\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"f4dca1e2e2bd0739\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"6c3e790799788bd3\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"b4381e820bf77a2d\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"eee9d54854d71ac0\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"5f102cd80ebb4844\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"3f36de9bbc450ef3\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"69d81c98fe380c6c\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"597e6ca958108cb0\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"f264a8269c2b390c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"be259dc41bc25841\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"a7b7a3bdc2fa5bea\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"47c6e7d7cd8e6567\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"5ae9386b6ed3ce03\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"328e24b0e35f3811\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"6e354c4924863982\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"d43deca11544ce95\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"8ddfeb3afc9a6108\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"0b5e8c8a91b04fe4\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"3bb2016023124d01\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"76ae22b4963f7e90\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"18bb7f4fea9ca301\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"e7437664636c3de0\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"33f886b7093530c5\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"1ab9644d5a1bd4e4\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"21fa5aaa4e9980c5\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"5a5ad3fcdd0ff25f\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"68166e9bea3d05ec\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"c125f962c7cbba7b\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"03716b8e2fcd393e\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"5467e3e54b2f9cb0\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"eee333f2777803ec\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"3cecf11d8830d26b\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"a42db0fe7e501ff3\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"a2cbda595c7a69e1\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"b2aa1df24c48d65b\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"73f1bf519e04fab1\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"24254c2fef365594\",\"/knowledge-medium/src/plugins/tables/index.js\":\"b9f6c22f4d9a99f8\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"b7e218f7753e8517\",\"/knowledge-medium/src/plugins/tables/model.js\":\"dee5854073628ddd\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"3829c1ef79ad9bd0\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"3d7bd505e15dcf2d\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"d3a48d91cb2900a1\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"4df713b36660347b\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"a2ba189b752891f4\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"d10a68fc9ffe88f9\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"0266e27ddf1926c9\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"1409c6e221b99a49\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"b2894514fd2fee8d\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"cc3d6bbdb47f956c\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"e060a2232412c206\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"53f26785cde90806\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"77dcfde7d0f5e94b\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"519c9d8e737c6770\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"9fc8277046a2f002\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"a32ed431cd2fc300\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"5f74edc3be8e093a\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"cb7080bda4188832\",\"/knowledge-medium/src/plugins/todo/index.js\":\"a8792dd5a6d74806\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"3ae5b07cda71f1cd\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"4bb24f2a909de10e\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"6ff42cd9b401ddfd\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"2fe98e839e97aeec\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"347a609bce671e32\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"bdac5097e611a0d8\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"ac0b51e3a900b2fa\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"91cd8b29b49e0e8a\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"97671ceea322909f\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"9e0e279c851e5d47\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"bb39d793e3837e70\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"e9736ab09cca4648\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"a04934fd591e4885\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"23ec2e19b0c63a62\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"2e48aab260ba22f8\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"025833eea7c84304\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"4e61f7449ea7b432\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"a5f79b78cd386328\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"f9bdc485dba23bcc\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"70615c65afb133ba\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"7c5745d8b7cfc96a\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"45b55190ed3b4cdb\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"c9901093ba6281a4\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"3b49e07c981a6986\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"be52816ce216f5c2\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"c32a24989c816842\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"63c39aaf8d7ae895\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"fe8a7735e2bf4c14\",\"/knowledge-medium/src/registerServiceWorker.js\":\"d95271a2489b81ee\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"0e8ac753f2d13f5a\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"dd123ac25ff7a905\",\"/knowledge-medium/src/services/authStorage.js\":\"bb0c91628f918288\",\"/knowledge-medium/src/services/powersync.js\":\"87abf964250a020b\",\"/knowledge-medium/src/services/supabase.js\":\"727f0bcdd0dec3c9\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"ca296fb4df6d3951\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"58d9cd73fc564215\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"657276dd12c6bcbe\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"7fbe487af4d4a741\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"c1699690648799ad\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"ca14a3cb0b9b7ac6\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"d573cf7d29f22ccf\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"5c71351612c83e70\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"2f6e226412bb68c1\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"e69ab88643309ed5\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"8a0c72e60fd34bd6\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"61d7b3824e6f233c\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"96282ad171bbeb8d\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"bbac228dff93036f\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"26731c07a47b849b\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"5a5fe4867e80800f\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"a375b33de62bd025\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"b4e2577921388971\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"c76314a32bc7d31b\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"99c1447694340a4e\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"175070351fb233e1\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"c4e627ca2140e668\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"f334c51c38359500\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"8cc1f48108feb158\",\"/knowledge-medium/src/shortcuts/types.js\":\"1118a28f5086685b\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"d47d2fd720f520df\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"85a0d1051c744bf7\",\"/knowledge-medium/src/shortcuts/utils.js\":\"4662409bd439e657\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"f1da95de216688f4\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"67df53d532ad6801\",\"/knowledge-medium/src/sync/byteTransform.js\":\"db1db4872326bfeb\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"b848ea1cc7ca9eb9\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"ac4f28ec7d396bc4\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"b1ea777dda829d48\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"a677e721a30a9272\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"6e68e583b1bcaeee\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"b30f59780843a944\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"5f37585f8726b1ad\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"2e3c3828fcebafef\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"38b3c581df705b76\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"7e5e548bf195e01e\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"efa1eb3dbc6ff6ac\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"9f01c61db3d4238b\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"ef4b416820b57014\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"c95f09cfba8e24d2\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"2ea3c1d09eea55ef\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"243879bf292c6f61\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"f3e8b3d49d0c5319\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"a317b9edce8c85d9\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"fb2b525f6e54a4fb\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"928dbca76481523c\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"a7e5b995f77618ce\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"68d9fc35c008676d\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"ca6ca1103f8fd25d\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"d2e44f9e33dd6ed3\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"26b018c735c83060\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"bf7afbabee0dcbec\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"54d116e697380ee4\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"677b79ee79ce05d5\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"be3c9e9cc8d94cbf\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"af450301debd4778\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"5c8c297a9256f011\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"65fdb5f91ce7eb18\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"252c64e5bfd07a4d\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"d9824a3d6d335fb9\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"d9d6dc29734a7ffa\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"bd6cf590a9f2f9eb\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"b47c6648709c9d25\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"25454d3c2570e4fe\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"bfb3a8b1bafc524d\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"8e50f4a118cc7eaa\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"bed88105efdb6510\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"de2f2b15d6b85dd3\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"d814c1738ba039b9\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"d418c7f7c1c7acf8\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"25e8bccecadf75c9\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"991fdf279535a89d\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"4f3cce5a6df6b71e\",\"/knowledge-medium/src/sync/transform.js\":\"184f36f158039402\",\"/knowledge-medium/src/themeBootDefaults.js\":\"50ee53a3474e0a1f\",\"/knowledge-medium/src/types.js\":\"9364adeee91d00d8\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"8029c21e775b935d\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"f1d92dd6558f3ef4\",\"/knowledge-medium/src/utils/array.js\":\"3b01a4b79b05ccbc\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"c4713113aac1472a\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"a4f155502baaec92\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"83ebd28d81c3b7b9\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"1e86b1cede0bcba8\",\"/knowledge-medium/src/utils/callbackSet.js\":\"d5f0a989e0dc3aa6\",\"/knowledge-medium/src/utils/clientId.js\":\"bfede6685b567e1d\",\"/knowledge-medium/src/utils/codemirror.js\":\"7572683676faa135\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"4d8e054054c58dfa\",\"/knowledge-medium/src/utils/copy.js\":\"7edeef0602a12a7c\",\"/knowledge-medium/src/utils/crc32.js\":\"3c2147bf15c7483a\",\"/knowledge-medium/src/utils/dailyPage.js\":\"17114321f76560cb\",\"/knowledge-medium/src/utils/dbForensics.js\":\"cf31ac1db6e29690\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"d8bda5b6e7df58f4\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"c82059bdd9447be1\",\"/knowledge-medium/src/utils/dialogs.js\":\"b50f79e9d89d4856\",\"/knowledge-medium/src/utils/dom.js\":\"6a7ab71bf3e13886\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"13b828e9e3a757ce\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"dc6e6aa5bced57d0\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"00b666f7bdbff42a\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"be05f7e67867341e\",\"/knowledge-medium/src/utils/flipSlide.js\":\"aa78cc8feb96cfcb\",\"/knowledge-medium/src/utils/fnv1a.js\":\"59415f10c6b6a0fc\",\"/knowledge-medium/src/utils/formatBytes.js\":\"36f79fcbdfe066f4\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"690c091099a04e44\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"132108228cce5e12\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"1ceb09c6043ae539\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"03593c88bca8fd0e\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"6fc4292b131f30a8\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"d3eda1b23c5788d7\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"f85d9cab270280e1\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"0a83c77cd63dcfa9\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"5832628f38585518\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"1054bea09966b4a0\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"c0d315183037ac01\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"ed0cfd0f946257f9\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"ded297522b23a0bf\",\"/knowledge-medium/src/utils/markdownParser.js\":\"a0a3a1e0ae9c427f\",\"/knowledge-medium/src/utils/memoize.js\":\"c8e0ed588027784b\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"b644864fd2ff437c\",\"/knowledge-medium/src/utils/nameList.js\":\"40a0632cdec61093\",\"/knowledge-medium/src/utils/navigation.js\":\"06b4947ef2025e20\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"a781f5b32da71675\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"89f46337898f5dfc\",\"/knowledge-medium/src/utils/panelClearance.js\":\"97e6f216badce648\",\"/knowledge-medium/src/utils/panelHistory.js\":\"678f8b358db0515f\",\"/knowledge-medium/src/utils/panelLanes.js\":\"95ad9563b046ba36\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"f64b2204f6593d88\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"b3aeff0883806c43\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"71173fc82c5129c2\",\"/knowledge-medium/src/utils/platform.js\":\"cb3471d4f5fd8f50\",\"/knowledge-medium/src/utils/pluralize.js\":\"d9aa2162a4888af3\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"a8f106ce3a69055d\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"95d30a7bf93194fd\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"5116315a0a7446c9\",\"/knowledge-medium/src/utils/react.js\":\"39bb92c2d144e7c1\",\"/knowledge-medium/src/utils/relativeDate.js\":\"f8874c5749e48785\",\"/knowledge-medium/src/utils/relativeTime.js\":\"3d1a19dcefedc0d4\",\"/knowledge-medium/src/utils/renderScope.js\":\"d2e8dfd970b1c7de\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"d2c1d216552a2c9c\",\"/knowledge-medium/src/utils/routing.js\":\"6cc5e85b35c0c1f2\",\"/knowledge-medium/src/utils/safeMode.js\":\"346c5324e1381ad3\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"fe9da72855908d4c\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"142b0fe1d19a5926\",\"/knowledge-medium/src/utils/selection.js\":\"a09d8f5628d20224\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"323c3bfc70e56d7f\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"ab1ef46be6d284f7\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"afc79420cecbfbd3\",\"/knowledge-medium/src/utils/state.js\":\"e57b0e32657885b9\",\"/knowledge-medium/src/utils/string.js\":\"f6dbed4f4c2ae6c9\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"b17ecd72868fadc6\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"bf80772bb355059b\",\"/knowledge-medium/src/utils/toast.js\":\"47252f152d63110e\",\"/knowledge-medium/src/utils/toggleStore.js\":\"82818df45a8f6f17\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"37c0a1df6adb8933\",\"/knowledge-medium/src/utils/userActivity.js\":\"9a7a5765c6bc1569\",\"/knowledge-medium/src/utils/viewTransition.js\":\"2c8734dda0b08585\",\"/knowledge-medium/src/utils/viewport.js\":\"6fdbf7d3f79dd7ab\",\"/knowledge-medium/src/utils/webLock.js\":\"b3b6d3742275aa32\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"890d5aff04847241\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"a1ee9d89d1e01bfc\",\"/knowledge-medium/src/utils/zipArchive.js\":\"2792c59a404781b4\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"99f78b671b53ebc2\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"6a5afc803bad346e\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"9f1f15cd0de41f18\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"06f222dc13034ba7\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"514962276066b465\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"1c411e0f626a3abb\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"954b9dc97d7cc183\",\"/knowledge-medium/src/vendor/react-dom.js\":\"576df1a9527bb400\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"22af6fe91902d8a3\",\"/knowledge-medium/src/vendor/react.js\":\"48feb9a5b70b54c7\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

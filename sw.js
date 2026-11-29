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
		buildId: "5f6e9ecc170d-3bc712f4",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"07c5d2db0ebf3e0b\",\"/knowledge-medium/index.html\":\"07c5d2db0ebf3e0b\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-DLOcWWwL.js\":\"850f219ddf073864\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CCl0iEyf.js\":\"ecd1e7572ee8d153\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-Be4CRYBm.js\":\"a633cf7f9b8d8a9a\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-FAfYH73i.js\":\"324fd1561032e314\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-2xvdAiwW.js\":\"5629e7821bcb70c4\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"6042849cdf6ac884\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-yWk54ani.js\":\"9ab0e61c1c5c42e4\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-Con1Z1Ef.js\":\"096bef330ba5142a\",\"/knowledge-medium/assets/MemoryVFS-B3TIXXid.js\":\"074188e1e97c44a2\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-kEkTpJcJ.js\":\"29fb1c63c33fd8ee\",\"/knowledge-medium/chunks/FacadeVFS-DXh8ZX6j.js\":\"02602f66c6119b6f\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DPbQTx88.js\":\"c7ed3326d1c9cf08\",\"/knowledge-medium/chunks/MemoryVFS-BTqg1Ibe.js\":\"6ace166e8bef2b2f\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BVRMnAgt.js\":\"c5950b21b3fd7ab9\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-C3-UwapY.js\":\"136922b4c7ca95e4\",\"/knowledge-medium/chunks/Preview-DetZobLd.js\":\"27192263714c9c2d\",\"/knowledge-medium/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/chunks/card-DgNfmZuj.js\":\"c88d27227275af96\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-CoUWR8I5.js\":\"9c9366796631cb23\",\"/knowledge-medium/chunks/freezeExtensionImports-BqYAAlmE.js\":\"b639193db1ee7d52\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-C2L9U1X9.js\":\"dd15d45022b04141\",\"/knowledge-medium/chunks/react-DE2wAiEr.js\":\"7b3673ddaaa61113\",\"/knowledge-medium/chunks/react-Djin4OI0.js\":\"96d8bdcf2694931d\",\"/knowledge-medium/chunks/react-ECFV-g77.js\":\"d2a7e91a26771723\",\"/knowledge-medium/chunks/react-bwib0vUq.js\":\"80718da80014a44b\",\"/knowledge-medium/chunks/react-d6x9UPdX.js\":\"042e8b7f1fa28b5f\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-8ijBFs2u.js\":\"4a52fb343d2bc0b6\",\"/knowledge-medium/chunks/react-dom-server.browser.production-DAB5IV3d.js\":\"a58cde991aff01fc\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BtbWSA1l.js\":\"6a405b8c6b20c36b\",\"/knowledge-medium/chunks/react-qZCd03Fw.js\":\"6b9608be1be269fa\",\"/knowledge-medium/chunks/react-v-TBY7nC.js\":\"0bd0341a5b1d6621\",\"/knowledge-medium/chunks/server.browser-CxKrgH9f.js\":\"b04dc06f6b0ddb2e\",\"/knowledge-medium/chunks/textarea-CwZVPXGu.js\":\"b71d6e10581fa4ac\",\"/knowledge-medium/chunks/ui-CVK7irXu.js\":\"0aba83fc7b7d4aa8\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"b1b325f55d3abfc6\",\"/knowledge-medium/src/appUpdate.js\":\"5c11589672049d49\",\"/knowledge-medium/src/appVersion.js\":\"26ac1b9e7d76d81e\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"3f97a4ee2ad1df7f\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"fc09872a5fb5f8c0\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"891520ad5a9f2f53\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"9e3102902d2cc09a\",\"/knowledge-medium/src/components/BlockComponent.js\":\"1d50128838c81102\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"9dc1c7bc5f2ca750\",\"/knowledge-medium/src/components/BlockEditor.js\":\"2019ed507a5b39ec\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"e27b9697238ee9fc\",\"/knowledge-medium/src/components/BlockProperties.js\":\"a99a303f6813434b\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"975d1f261237efc2\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"daa05a73edded109\",\"/knowledge-medium/src/components/DividerHandle.js\":\"0354ab6f231784da\",\"/knowledge-medium/src/components/DraftEditor.js\":\"afca346317303bfa\",\"/knowledge-medium/src/components/GutterPill.js\":\"95bc603a5dff56f2\",\"/knowledge-medium/src/components/Header.js\":\"ba8f3febc26f8955\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"17f276276f60b541\",\"/knowledge-medium/src/components/Login.js\":\"0c27e969b5c66daa\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"f308f1a33c5e29bd\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"34aaea602a9e803e\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"f8a1dfdabbd45cde\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"61f451a011d9f41c\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"332321a07355c1ed\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"c6ac1b623b636d30\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"8c626bab1eb9ee0c\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"aff76d0e0a80aaa1\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"17fc60b77a086667\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"c9d350492be1c255\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"162143385750bac4\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"1e5858702d80b17d\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"0bb7f51e1b458344\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"2fe0e167d8bbbe1c\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"f831660effe966ae\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"7865b42dbf1357d4\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"09d3adcd58629fb3\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"64b8cc0e848210b4\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"d2928644b03c1211\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"af452d34fadb7e3e\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"b2cd7c27600ac5a2\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"aaa24ff354da26f7\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"0b55dc760fb98d14\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"baa1c87b6f9f6829\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"51a11c760eca7942\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"e190095e0ee15dd4\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"1f97736b96ada4fd\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"87c84677886d8cf0\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"ec77337d510d36d1\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"66f6efc350231c5c\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"ef267248cb9b9823\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"a8a63b6dbdedfb54\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"40ded7e9d5d66edf\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"d949882bd921947c\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"2717fa8576c7d9d5\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"dedcf414b0a32a3d\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"865dce439bef030a\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"873f63893efdaacd\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"d58df1b70f6f8d07\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"f44d3c7d01793ddf\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"cc01daebdcb91300\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"9d880e064ad69cb8\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"5c959861e7ce6ea9\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"91e1fba04e205066\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"a392abaaa7cdd444\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"d5b61a7ac307b100\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"d2d649d41ed661a2\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"10ac2cf6bd17fb46\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"6012a13993e2329f\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"3ac9a04dbc4939a1\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"e62428ff62d3de40\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"d99df07f155aa4af\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"d817a8c04285c3de\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"a18f1b6e7df1da3c\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"13ecde4a6e952f1b\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"29610f39d699ecab\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"f5c6c55124436352\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"23441ae79aa0d419\",\"/knowledge-medium/src/components/ui/button.js\":\"d8bed3da458fddd4\",\"/knowledge-medium/src/components/ui/card.js\":\"3d724f4b7e34f0eb\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"7d05829154f48bbf\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"478d5171cdf163b8\",\"/knowledge-medium/src/components/ui/command.js\":\"8a3ce791d182884b\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"39ac0b49fb33e51e\",\"/knowledge-medium/src/components/ui/dialog.js\":\"dbedacd51baadc61\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"677e17b501b49b6e\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"3ca1b909a88a89b2\",\"/knowledge-medium/src/components/ui/index.js\":\"3c935bfbd5ba9e64\",\"/knowledge-medium/src/components/ui/input.js\":\"606abd94293a0549\",\"/knowledge-medium/src/components/ui/kbd.js\":\"a194d04822b25329\",\"/knowledge-medium/src/components/ui/label.js\":\"e69bf6a196c71876\",\"/knowledge-medium/src/components/ui/textarea.js\":\"c9d755f7272919b5\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"7cb1735e924c919d\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"dab5fa5ce77634ea\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"b43fcad693577948\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"41795a19a0151f8e\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"e2fdcd0648673bed\",\"/knowledge-medium/src/components/util/error.js\":\"b4ac5b12ecf1c435\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"661b5d15aa42af55\",\"/knowledge-medium/src/components/util/suspense.js\":\"2280e3ca39559a27\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"d3c98f6c22de4b60\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"92b640d221378fef\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"1b5db8a7d866e306\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"76abb2d723ab8cea\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"b3f8d4e24f0ff1fd\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"bd3639fd4c17f193\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"e6185451bbd058e0\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"706c0bdd647ac754\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"aff24a473d5a03aa\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"1d6633f9a08c4410\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"b655d888e29e50cb\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"3cd85816277776af\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"dc146071eaf4e570\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"41c203d06c39d7d6\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"e307551e723b349e\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"b5574cfcac2a4c19\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"55ebf83d72d64350\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"b9a847c6f91e08e4\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"fa94b21cddc820ec\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"f0c41127010ad559\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"0f79f5d9ca03a51b\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"dcf9e3334a4375c1\",\"/knowledge-medium/src/context/block.js\":\"dccf87e7f27f9c81\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"eb64e483a2e48586\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"bfffdd682b666b70\",\"/knowledge-medium/src/context/repo.js\":\"330db18fcbf59361\",\"/knowledge-medium/src/data/aliasClaim.js\":\"00d469064aa6d342\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"49681b0a1217cc4f\",\"/knowledge-medium/src/data/api/blockData.js\":\"fdf0c5f76b62bde4\",\"/knowledge-medium/src/data/api/blockType.js\":\"9fce4ec4cfff21e9\",\"/knowledge-medium/src/data/api/changeScope.js\":\"90062c53efb0cfbf\",\"/knowledge-medium/src/data/api/codecs.js\":\"7cc267615823c432\",\"/knowledge-medium/src/data/api/derivedData.js\":\"3bd3359b53da45a3\",\"/knowledge-medium/src/data/api/errors.js\":\"a6b4af0efd9fea66\",\"/knowledge-medium/src/data/api/events.js\":\"2f8ab104d412c6a0\",\"/knowledge-medium/src/data/api/handle.js\":\"4b37abe7e68683d2\",\"/knowledge-medium/src/data/api/index.js\":\"934f44180df91601\",\"/knowledge-medium/src/data/api/mutator.js\":\"8f5e1fd66c12907e\",\"/knowledge-medium/src/data/api/processor.js\":\"9ab4bb2e4641211e\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"36a71a5611de4f2e\",\"/knowledge-medium/src/data/api/query.js\":\"68bf33c485c299f8\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"dd224a7752c4b161\",\"/knowledge-medium/src/data/api/schema.js\":\"4b37abe7e68683d2\",\"/knowledge-medium/src/data/api/tx.js\":\"4b37abe7e68683d2\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"4b6c3f15853f2ce6\",\"/knowledge-medium/src/data/api/user.js\":\"d503c5e7354f0f2e\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"fae8cf87024fffb4\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"00a6aaa219528afb\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"30ec571a37d43440\",\"/knowledge-medium/src/data/block.js\":\"35b2024ddd29743d\",\"/knowledge-medium/src/data/blockCache.js\":\"351414ade84b1c65\",\"/knowledge-medium/src/data/blockId.js\":\"6fa171867145449d\",\"/knowledge-medium/src/data/blockLiveness.js\":\"83f5af77adfc18fa\",\"/knowledge-medium/src/data/blockMerge.js\":\"180691e5421419b5\",\"/knowledge-medium/src/data/blockSchema.js\":\"5a7676b2a3baf3ab\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"2dee4080b1b66bd0\",\"/knowledge-medium/src/data/blockTypes.js\":\"ee772b258a9585ec\",\"/knowledge-medium/src/data/childrenView.js\":\"5c59bdade1cc197a\",\"/knowledge-medium/src/data/clientContext.js\":\"55c9fa6ae575672a\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"28657bd505f64d9f\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"458d1a1cc18cae07\",\"/knowledge-medium/src/data/derivedIds.js\":\"299f620bfb55b993\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"993dfac07c4e889b\",\"/knowledge-medium/src/data/facetBridge.js\":\"36b61542eb1bcbc6\",\"/knowledge-medium/src/data/facets.js\":\"48d823d88ebb9054\",\"/knowledge-medium/src/data/globalState.js\":\"bc030d4aea695879\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"ec52162c7f3b7d44\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"ce5a0cb6fb77a73d\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"62d083ec648ce780\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"8a179bd86a603258\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"89c030ee765163dd\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"b4e07970c6ff3a64\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"a9ad7c9f9e4312b1\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"cf8930679d543c46\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"6d6abce02a12759e\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"504210e39fde022e\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"ad6f3cd7defc868d\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"3d6e9e9fbcd01415\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"fc2b2d2c92dd14c3\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"91a5f298129116a8\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"b29cc6c0e703fc9a\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"9bd6e34fe4384e18\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"97726d28ea319a36\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"3bcc7ae3be471a36\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"ad3a71d898b322dc\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"8f23bc5778515684\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"7b73d45aa35a11bf\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"ade97238e3e33769\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"f00e96462f6bde53\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"c609f98264e26f6d\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"29039a6ba10e99c9\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"eeebe1fba9be7c74\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"c423896c73510e90\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"5248810cf9311893\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"2a9afc37d9a1d1b8\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"de5333dca9f38553\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"6f471e1749abc431\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"fed7d2172d06ab86\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"a808807993fea3f1\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"549cf2b0ccab2c9f\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"a8d56b1062472cb9\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"5550ee28c9112b2e\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"a38e9be5fa9226f6\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"78878af2d336367c\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"398800f249919c7e\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"a18e7498a2126dd7\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"904625eff4918b50\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"9cf0b7a829fbac57\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"715f2e842de0a119\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"a637d8523dbe4ebb\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"5e7ed50d66822cf2\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"f5f36e69af7bd851\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"e75f43db97f0cba8\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"2daf1c5aa2ca9008\",\"/knowledge-medium/src/data/invalidation.js\":\"960d69fe5cc85cb9\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"f8f2b07f5b49c021\",\"/knowledge-medium/src/data/kernelPage.js\":\"a6f7248c5dcda7b4\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"c526d1aea479c038\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"c2629b619cb9d931\",\"/knowledge-medium/src/data/localDbStorage.js\":\"5f5e7a03fc3f4285\",\"/knowledge-medium/src/data/localDbVfs.js\":\"509023822810dae4\",\"/knowledge-medium/src/data/localSchema.js\":\"61355355c8efa3b6\",\"/knowledge-medium/src/data/maintenance.js\":\"a8b3c336fecfdcba\",\"/knowledge-medium/src/data/mergeProperties.js\":\"411428989390e76f\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"da050eae59006347\",\"/knowledge-medium/src/data/migrationsPage.js\":\"9e5a6766cc4473d2\",\"/knowledge-medium/src/data/mutators.js\":\"5f69d702d73847fb\",\"/knowledge-medium/src/data/orderKey.js\":\"e08c222c34cf7d98\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"68fd1f8af445d9a1\",\"/knowledge-medium/src/data/outlineSurface.js\":\"e74d75c5ac0c5906\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"44dcb81530bae92c\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"aff7a7ad674de89f\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"0528e2c0492c28d3\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"cc17ba7cd42cd6b9\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"24aff2cf013e1761\",\"/knowledge-medium/src/data/properties.js\":\"0d3c0e8663fe5136\",\"/knowledge-medium/src/data/propertiesPage.js\":\"8017264aec647f84\",\"/knowledge-medium/src/data/propertyChildren.js\":\"f8825047787177b5\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"56d44937625f2856\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"1f677f03468af2b2\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"e09a42fc1f1c3892\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"a716545d836754a6\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"cf27403eeb88ee9b\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"c860ba5ac7bbb520\",\"/knowledge-medium/src/data/propertySeeds.js\":\"def0a968bd322fcd\",\"/knowledge-medium/src/data/recentsPage.js\":\"a9cd47740da354d9\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c5c63290ad5f1648\",\"/knowledge-medium/src/data/referenceBlock.js\":\"dae8552305a4ba55\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"ab76be7f11378dc8\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"e9a5b3e2ccb85829\",\"/knowledge-medium/src/data/repo.js\":\"5e200770d6ebecdf\",\"/knowledge-medium/src/data/repoProvider.js\":\"f6948fe30e5fc5a3\",\"/knowledge-medium/src/data/rowProperty.js\":\"d84f796bde1e5b4e\",\"/knowledge-medium/src/data/searchFilter.js\":\"864fdf3606397807\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"de504b45a2c714de\",\"/knowledge-medium/src/data/stateBlocks.js\":\"54f67ebf17d158ca\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"da95618394ceb843\",\"/knowledge-medium/src/data/structuralInsert.js\":\"d6cc64b1a007e137\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"9aee6c2454c805fe\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"fe243303ff98e54d\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"3dac8b9bdbf6f994\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"17782c23ed9eb750\",\"/knowledge-medium/src/data/targets.js\":\"ee3ba37d99f10e01\",\"/knowledge-medium/src/data/typeColors.js\":\"ea33f98bc2807b24\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"2c9173db537724f8\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"21bca0e57c13abe2\",\"/knowledge-medium/src/data/typeExtraction.js\":\"a2707214fddb676e\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"425fc5e81ed0ab31\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"1538ecd5ed89407b\",\"/knowledge-medium/src/data/typeSeeds.js\":\"e0f71940cd43bffd\",\"/knowledge-medium/src/data/typeTagger.js\":\"110f70d21ceb6e09\",\"/knowledge-medium/src/data/typedRecords.js\":\"304453e4140110c0\",\"/knowledge-medium/src/data/typesPage.js\":\"3ce8eb470b5eae9e\",\"/knowledge-medium/src/data/userPrefs.js\":\"bdcdc04710291f0f\",\"/knowledge-medium/src/data/userSchemasService.js\":\"d4c2befb1ad05f8c\",\"/knowledge-medium/src/data/userTypesService.js\":\"5d6fbdfc73b8057f\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"269ac6c6c74b22f5\",\"/knowledge-medium/src/data/visibleChildren.js\":\"7d8cf87cbac8c03f\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"0879f10bf5338893\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"33a726b967ab73eb\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"707dede2a450720e\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"b8281edc31faabb7\",\"/knowledge-medium/src/data/workspaces.js\":\"2659eae78b732800\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"6a8f64643d2c0ec1\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"c686a7fc0911463a\",\"/knowledge-medium/src/editor/atTrigger.js\":\"ca858c859d0ff161\",\"/knowledge-medium/src/editor/autocomplete.js\":\"c9eb66552345b1cd\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"c48e26202446abff\",\"/knowledge-medium/src/editor/contentFlush.js\":\"ff7906cbf11513c3\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"f444f334402268d1\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"14ae162388c236e7\",\"/knowledge-medium/src/editor/insertImage.js\":\"b46b8ae82f38e83b\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"bbe7b1ce535174f8\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"4197b6846c661b6f\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"8ad316249a2f1307\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"1574471aa14bd4b9\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"a17f6b920ada6043\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"243362d70a50912d\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"f1716ce89167310d\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"37f760694fc24149\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"e49a87fa16a91533\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"52bf1e61c81df477\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"f2cdfaa773225208\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"9334f0d3b913b5cb\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"4b9fc4362196576d\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"0f27900465cd5d32\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"611817b1501eba24\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"e5bf793550712b33\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"1a086436be98de3a\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"ff7fac9dcad0f022\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"5fb5db59d6c50ac6\",\"/knowledge-medium/src/extensions/core.js\":\"155200bd4fa34e99\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"de9abaa92187ee55\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"2f2e1637c88e9be3\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"8b38e92201353296\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"eef9f627a479fbed\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"fc93604c29613e4c\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"c120b213574be55f\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"9beeb9907b118993\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"6b4846030bb00455\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"42cb627a20eb3ba8\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"bce51169508c5dbb\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"9a0412fbf338b7c6\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"cee9e5652da187a1\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"d2598aac66bc5ffe\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"661c909670f2c431\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"f2f99caeedad047a\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"7418e5a5bffbf4c6\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"5638083e253bb10e\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"6d9bbf57e0933600\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"6e4c5b35c18d92d8\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"75c1500afc952785\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"46fdeb51ce5d63fb\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"cbd9408366ca0657\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"e45915da58b94ba3\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"db64dbf165968203\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"7484897466b6b0b2\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"318e59ccf331ba18\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"b1f4747a5038639f\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"69fdabb9ad86a027\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"d86b5b69fc2bee86\",\"/knowledge-medium/src/facets/facet.js\":\"bdb3f637cfab34e7\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"9f954588d105808a\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"3045c7902f284ce5\",\"/knowledge-medium/src/facets/togglable.js\":\"53fdbed7ced9ffff\",\"/knowledge-medium/src/facets/variantFacet.js\":\"537ce3ae29e6bda2\",\"/knowledge-medium/src/facets/verbFacet.js\":\"ba4383b13dbdb374\",\"/knowledge-medium/src/hooks/block.js\":\"4bc6cdbcabfc936e\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"9d191510386319e0\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"3e43a351797c150b\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"13ae31468b6b99be\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"5f7632134dae3281\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"bd4926ebe752f829\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"637782088996e459\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"ac7e84fa90719faa\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"cecc2c4ac8387e18\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"45f7ac42a96c31fe\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"303dd4cf5db25836\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"5066a338b1a38485\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"97807fbf6d17bf10\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"b7df6cb4d7ea9bdf\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"da24ddd7654b72a8\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"b5f35c63abe687eb\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"177ca7a10308e198\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"ee05dc625cefae63\",\"/knowledge-medium/src/lib/utils.js\":\"9dd94c5ded0838c6\",\"/knowledge-medium/src/main.js\":\"13bfc1a0e6e84865\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"72e06b874136364b\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"eacf266f2d6a7b56\",\"/knowledge-medium/src/markdown/context.js\":\"b006efec7570cec0\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"a8372981516b4888\",\"/knowledge-medium/src/markdown/extensions.js\":\"1e6b4a2f427bf219\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"66d9dcb9b66eee42\",\"/knowledge-medium/src/minimal-editor.js\":\"52f973f99b4f7036\",\"/knowledge-medium/src/paste/armedCut.js\":\"01d134f68838258f\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"3cf5dbcdfd68fe03\",\"/knowledge-medium/src/paste/clipboard.js\":\"1bea1807ec29711e\",\"/knowledge-medium/src/paste/decision.js\":\"ba9f5006160d30e8\",\"/knowledge-medium/src/paste/operations.js\":\"0e8228c1b8561dd1\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"aa06ec1face48d57\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"5098ace78c90eccc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"bf8bbea46239867a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"8e50125d955fb5f5\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"99ba0e56f27c53b6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"38e346376dd1aac0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"6a00a71f54e67e53\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"ad993ff2ed745bf9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"9d32d632ee54f036\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"b107ce2e5c6e58c1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"9d2b4cb639b77d95\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"95f6006acacee809\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"a7da72c3609d736e\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"144ef906100510e0\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"db81c962fa1b19cd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"57c56e539bcba916\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"bbf7504b119bfaef\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"82cabd43424230c8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"ee4d00c098e8c95c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"72f3a922cefcc08e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"edd0264e096286b6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"bb7dc2d88c81f1a0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"8f5816716c020fd6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"00d3f358de94f8f3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"fc7dcb6ca4bf88c6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"9f613c8244f7105c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"4bb1bbfc5e097171\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"26d72f62a685c71f\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"f7bb17e63fd9dad7\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"3ddbc768390ffcc4\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"1c28bd49b46a1c00\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"29bfcd8dd8c6fcb1\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"00eab9ff63b875f5\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"a35bf52b33c17271\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"795b8eb2d157ad44\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"2af8612b91c7acf0\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"156e655d1e9a496f\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"d8091c46ca844582\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"dd9bf7e8f8117c57\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"e9a4440ad12fe738\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"8e55a98ab70d8b86\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"dfbc47f3132d218a\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"c544546cdcd8495f\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"115e76be7329b157\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"2e65d5c793becf32\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"0bfd284bbb185726\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"f50dc16dc3c3c8ea\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"7b913eac1910fff4\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"2a1381d065aefa58\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"5b0bed20b09bd24f\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"aaec33925fcdc5cc\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"b366bbfd62f5f58d\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"ef598f67f52a02ff\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"33162f121b6a68af\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"56fd1dbefff56164\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"73ba426b53c052c2\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"ea31c96285e71570\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"cb12669c216228e2\",\"/knowledge-medium/src/plugins/alias/index.js\":\"129b65598ad4a159\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"698b468488cf034d\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"d58beca8eaa0cb4b\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"14bddfe604b9b033\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"9aaeb3b6020a2b23\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"28877f8851a6ed57\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"1f706b03c51996ae\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"9788d55e9b586371\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"dbcbd4602aae8bdc\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"c6f03502e8ca8bfd\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"e22f546a827b75f7\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"acbaa6bee67e5bc4\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"df14ba8db55cb574\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"51422b49911d8047\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"1cdb6ede238964cb\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"ca657a670207396d\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"4ee07fce9680935b\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"964af7dcb6b053a8\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"094d3bfc5ce2a4db\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"1c7af084784654ff\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"d55011563236ac4c\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"3cc814fa3dd6e32c\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"6aa190557d7c677d\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"a0b85f835da0f4bf\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"51010c8e7349e79b\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"987301cb353f97d9\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"68c392d0f694847e\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"4ce42508efe46591\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"909e0ed4f218ddca\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"188cbce36aadacc2\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"9a627b62200dffad\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"0b115bdf1dfb39da\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"e1ed3c5cb8d6711a\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"7cf3ac1c6fe8d7c0\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"2b1b291b1e4291ed\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"e4b85c431d2bbae9\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"739658e70031a9d1\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"eb804c507c234185\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"0ed4a4a05834b9b5\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"0b2f7715f9ff559e\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"4064b9e758f3a47f\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"fc03d77ce55081bc\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"5b27dd00efcd3304\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"3801f55d297c9e2b\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"6d06f32ed02013f4\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"b553bfc056bd348c\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"e9b8afae014b1c02\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"331d27d6bbf26a43\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"2a6efdde9b4e68d1\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"89c23cdcf93db28e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"655a6ba2b08a0438\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"1e75e165bcb1f011\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"064d23bc43817626\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d2e9ba85ca869b3d\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"a4b857604585bdd6\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"074c130aad7d372a\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"b9429426a05aafb0\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"3940308d61538c89\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"64804623750b275c\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c49dc82f01ca8b44\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"e7363ae4020a0e2a\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"a06c3c42a88556fa\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"6d3d11c62636d096\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"16a94a40b5442a04\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"95a0caa78384f9c7\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"2de677f79e9d89f2\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"c0b92ddd033b5b62\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"69dd059a8d41be74\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"1364a54a278c6dc8\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"e9c35a34dd74b594\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"4db2005c7b23c985\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"5cda52b5ecccd9ba\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"93242dc7b3acb898\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"a5e9422f6d986353\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"089f5812ff54d560\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"40ebf9078b25bcb4\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"3cd5c6c22017e02b\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"677751bce0c6e8d4\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"9f304eb978e967d2\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"2acdfbf47c9391cc\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"a6361f1f4d31a67c\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"3d651449bb86bbef\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"b464aa0c0a1b023a\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"27d06b91537222a0\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"0e34ba271b0a9b52\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"964c68d7f24ecc9b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"a4fc2f5ca6870a95\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"566b60728c2194cd\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"1158c48448913774\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"8e3a45fcc732c5a7\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"d1787d6dd397474a\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"ee058cc3eb3a0138\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"0c616a12ba7b3ce6\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"3f582e88b9a03c3d\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"12c674e3ab08dd1d\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"4f2154fcc7226bfc\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"9b569efd61bcb0e9\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"9f8c5db32281ee66\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"2ce8323b4bc41be6\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"b58624e9ca192203\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"5363851980e096dd\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"c228981474c43a69\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"3fafdb7f0dc2310f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"140d4a3b23e5cfca\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"6c9549e9a03ef67a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"b52ba41a658c9d68\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"a9172842f68655fc\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"9b7665285e5ca1ac\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"9301756752e26f6b\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"6abbd982dc9bf0d2\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"0e7d7ab5d6df7d61\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"8bee52dc6908dbd2\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"92c5dfddceb53ab9\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"3a3bfb36071fcac8\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"93d70b7d591c64cb\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e4e22df618171d77\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"4396c507b99d455b\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"d509f3394b9fa31b\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"1707d88c1fc698da\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"6904db61a1808940\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"9e9b189e902692ae\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"625e8ca88d91c19d\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"0d68184d94c168b8\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"7dffe589113b816e\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"9199bc0859a64bee\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"e349698db6c59d76\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"96f336c62b4b716a\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"e596f8dcedd13946\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"db82fcf0ed78a4b9\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"4374f43ea516dcd6\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"b44ec1a8c60c427d\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"34e3c6088d54649a\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"8ba5c3b89672dc2a\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"6ec30a3e5949c364\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"fb90999c160bb22f\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"64f9587f761ea7b1\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"4138431f9e56d593\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"92b95f3a180b16e2\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"4d01d7eb920d7ffe\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"051f4f3cef1f50ae\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"7588da98dd5e515c\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"bc769c2b4e7387da\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"73612f5949d4f146\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"98c7f512c60ff5c3\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"29bc849a47133837\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"aff8aca030848d6d\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"35a60cbd8b45f998\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"c0c72f5ed44b038d\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"7090436f2eb1e0f3\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"327308e352c4d4dc\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"b4c186063016c04b\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"253a0b179831cd9c\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"ae43f170b49a9708\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"d8991a2cd83d808d\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"66d369391ff4afca\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"9b18d7d88db2e12c\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"157bd4e75a2c1a30\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"52b96e6ca541f596\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"eaf5e735022b8da7\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"fdcf957545acd8a9\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"f1ecd0c8afbede10\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"29b1cc1e08807389\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"326e67023c551704\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"d6c4837e1bcc68d6\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"f46ae4a781c3a1ce\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"267a82cc9985f67e\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"5fa480df0b18ab12\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"880f6ac4672ba540\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"13549dc4590296c1\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"35ec7ed35913b072\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"b8eea48247e8a6b3\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"30e98e24fd0e94f0\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"d06cbbc79bbb9ac6\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"e265bc3faf7c4cf3\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"7a565082db6aaecb\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"af9a8c17fb15cbcf\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a4d384f4bd9fa0db\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"4e7fa3f90a30fb28\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"36d206b27781059a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"9d8ff0e4525f33b0\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"fd73e8b7f2741143\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"cb4aa0f3052c7550\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"6be5695873d2b5b8\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"13718faf1b48892e\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"7b4eb46ba8d8e6cb\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"e90a99e3a11a60a9\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"5c0880f5bda2c252\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"801d2eebb26b9025\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"af541b2fa5c50f50\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"57356bacfc5dd84f\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"626ffcd9fbe1e21a\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"4362d3e4ee18463d\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"9bec85a342e7f1ee\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"335dc72ed2a287ab\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"c3e358891ed8e425\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"b6dd3e04a3a7fc52\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"4a5259cfbc1d94e8\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"2893af3485ddbf0a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"4553422e2117e960\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"61191e773f4dbd36\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"b30845b7a5bc8867\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"05815a42dbf950c3\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"205cfcb01398ee22\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"ae3b354efe7d2aa4\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"149586fef5c87762\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"64167b26bff558a0\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"262e3571147dc146\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"bebdf5b6a6cb85c6\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"cc2f2e6b8ec0035a\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"a4cda7b600907cab\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"9400c17482c7200c\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"137c35e0dd75233e\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"8c947695abe7a5e3\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"fb12d41bd3e64aed\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"66727dab77f0a2f3\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"c00ed84a6186022d\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"d57879c362cae8d9\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"5093c6a35cb9bb1a\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"a27fab93c91ccc56\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"c3ed24758e31f5b0\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"47c93fcf8bbac3e4\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"0ed64ea4e234e003\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"f702da8aee70f181\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"828699ea3863c025\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"366908c93de60fe5\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"a0f352699128c2d9\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"3d797fd5040a9478\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"9578ec722562d88c\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"1f3de6bc9c420e90\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"1ba20ee45515f7e4\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"601332ebb899271b\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"766b8fa3d5c33309\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"1e96eeee5016d840\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"48704effef4a1db6\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"9678113fd826a4c1\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"4d5733d7b0f55cb9\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"63f01a50d11468d7\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"0daa4acdba0e98ef\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"c59e204dff359d66\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"01c96303eafb8cf2\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"0d1341625da27f0a\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"6c960455d993bc74\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"50839b3f252850ae\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"025b50f2f204934a\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"01da198099d1ce02\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"62cb3f8934ae5a07\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"1ab620050128c1ab\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"9012dd4e6efde465\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"8b5dcb602f004346\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"19f3097db23ad757\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"1e85b0147328de9e\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"e04f2861c4d689f7\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"9abeffe2f7e23bda\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"7469950c4216fb2c\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"60f4c5ab154d9959\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"781789d905b9e2a8\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"81c2f5b94f5b6d64\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"ef66bfa673bc5f2c\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"dda2d180e5b91703\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"cf6f574d7bf4ea97\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"e8a94f9e90bdcf34\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"f8833eddd67efa66\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"bcf92bd1de18e157\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"45bd1de79703cff6\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"d679f7d854f46179\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"caf7291380f2472b\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"b8d54490949b170a\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"55b27f98eacfd370\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"18fea4ed3fe3044e\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"9474fb7956d81999\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"0ed7176a37522e15\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"00d24549d057bfc0\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"643dc73b7913d28c\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"7cc949044066c4d0\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"de96add51860ee52\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"7473301665ce4f7d\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"95bcd850bf42aaed\",\"/knowledge-medium/src/plugins/geo/index.js\":\"b3bce46a6aa7f63b\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"f48357d3a2472bb7\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"ecd14bcc6199c7b5\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"ef90444aae1c3ac2\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"469ede469c83127f\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"444c1388e49aa3c3\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"f19fb0108954c5c0\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"3f3859920d46db16\",\"/knowledge-medium/src/plugins/geo/query.js\":\"a3aa725af0eb7372\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"76497a088412b13a\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"daf23b1fbe79a4e7\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"51e698db82fc6435\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"6838790e58643c3f\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"7e63e60feff51ab8\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"2f097b9aa24faae1\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"f1388def9c59cc77\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"590fd70704763785\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"08b3e838d7667af6\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"46466bbc93b877bd\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"83d3de7a9df6ef6e\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"21d87e57c6123f46\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"20b7eb3c35a3eceb\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"d53c9e49956753bc\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"718a2620f6072886\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"75d72d99b9ef4f76\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"306825b3a9c72898\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"f33cd4140ed08754\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"628cc326db71067c\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"58d5a48b1d3e1fb8\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"af16d22a2fee041c\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"4a7a4ee8e4e92763\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"076d569d91b51220\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"604547310022a332\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"b7a9f2f0a1ad04a8\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"c167562055dda0d1\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"ebdf01af5140bc57\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"eae6abfd7ac1cbac\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"7c2bf11536df4696\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"d78e6a34bf4e3c87\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"a2512ac5bcd665ce\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"e9dc678329486ae0\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"d6815543eb3f07f1\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"1aa9d85203ecc985\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"72c0588d4d90524b\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"5acb40679a6ba1f6\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"15975ebc28fd5db7\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"45dc794aff69253b\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"73dd0a495c0516b6\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"9954e68b1b332b88\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"101d4bb366d7798f\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"61fca19ef0de548b\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"93bfb3a0b3f691c1\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"d1c68adb70d32647\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"d7b2019969687253\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"6c947a8eb618b158\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"c78890c2a6638bbc\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"56fe69101182612a\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"bb9c5cd06eaa5562\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"cfd70e702b0c4849\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"03ce66e220f96fc9\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"459adf6bcae47c88\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"ae16a6ce905a6d4a\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"5e08d13f92a11409\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"a8598f77d8a85aa1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"fca0f068ea161684\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"acc412e20d6a3922\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"b2b8aefe47ca61e2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"c138d2a2dd1165fd\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"9756c96cf2e29fd1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"25d4a504b64802e1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"5ea383cded2c1493\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"02e2e9eaf3c90a79\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"da60314d80d8f5ba\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"8d0337c03b563d56\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"1dcb87abc9506183\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"184e0996a78c5b99\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"983ee3aa8e7f8686\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"1068755832420445\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"edb9b874976b81e9\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"99f64b99ca885063\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"235ebb5b346319dd\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"bea5f7d960482edb\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"7e0f01098730a563\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"69034a7f38a94493\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"1e21b334cba9ae84\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"544a33480459ae10\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"585302a0bcdb2a08\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"834c0b7c9a67bc93\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"dccc7288a7973e17\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"601d07180a4b0936\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"d48945686512cec3\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"403c9f73e2a037bf\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"b338a1f68b7eea82\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"62452b3425adb7c7\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"0932e7d7b65cd59a\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"8b33634566b7a0a0\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"349a68910262f202\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"931ffd4863ad4b3f\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"4ae0f224e8fe191b\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"c0a91d9fe08cdece\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"b11ddce91cc6be85\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"71eb44b376e4928b\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"d3397bbfcee9940c\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"13cfc064e09e871c\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"39dbbd6cdae7cb1d\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"c493c632060b6055\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"a01148ac0778779b\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"5f8de9b95eb210d5\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"0f057dff4c1a2ca3\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"5c9b0e7085e4a735\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"7382407c69700634\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"7592d23065be97c3\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"1b891210a763822f\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"8d267d97658e8690\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"762a8e365d8d0ebd\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"a057eb6a779b82aa\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"a4c2c64fca22ac92\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"dbd728d1f5c93edf\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"33fbec8c82f85b0c\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"6d6dc92d86247481\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"0d0d6492777acdad\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"95bfdc2cd5a8a2fd\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"bf9a4faedb3d9932\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"e552cadf0ce8cc89\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"3e1a5c3ae0404276\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"c8623b687802de96\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"69fef292353603b9\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"59a4ef0c6bc92427\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"578a986fb7fbe234\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"83e451dc062b6b69\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"85c2629774150662\",\"/knowledge-medium/src/plugins/recents/index.js\":\"cf946aea6e2eb51b\",\"/knowledge-medium/src/plugins/recents/target.js\":\"87165a00ea4b511e\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"ebd90c9d90769a6f\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"7294cbdddb38efba\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"6d55a1cf09044085\",\"/knowledge-medium/src/plugins/references/index.js\":\"0b058b90283efd28\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"fc74dd8313c51ed1\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"fd46256e47d66f56\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"8360b515f9c98d75\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"138963c8d5ea10e8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"d4afa9946d6ca2eb\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"b46b80f60222b055\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"03a7ad3e9e99f216\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"ef7471d25e195d87\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"3db3c16047a68aa7\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"9844c7aa6c3030a2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"744821efbff947a2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"9c1f5c015f4feb3c\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"c9dad51e7e4a800c\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"ae9e235bcf963512\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"ecd6d29d3f14a94b\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"0b747dd4fc99dc57\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"02321a6fd32ace0d\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"6197651116e3324d\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"8599071badc6dad9\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"516d3200b5bbdb89\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"5b21c16bf23978ec\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"6365ead1170639b5\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"fad78f9e424b7a4f\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"9f0f02be7df89055\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"57d4e7d3e6c51658\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"2b4f773ffe1d302d\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"36f4bd80919329c2\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"5c5aead87fbcfeab\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"2d76cf8406ee926b\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"fe0b4d331ec9ec5e\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"2d01b4cc890d47c4\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"22c74bda62eb5fdc\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"14c43fdf896f0bbe\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"3e349fefb37ae2f2\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"b96b336fb7e49e88\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"49808188b2bb295f\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"11272e39008e4988\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"ad5c2e850bdd7592\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"ce20a7eca4788ac8\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"eec2243dd80eed1c\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"9cdb7982270b5eba\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"6f87da7ccbd902db\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"ae4b3ceb6c94ab82\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"d5ecbff8e22834f4\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"6deaa0dfab19ef29\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"8f3ef11ca8f6a487\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"8de550dc6ea6758c\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"d2c27ed5fb718ec4\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"bd9d5ef8307a8b31\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"91716b4756827071\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"2eb76c46a8c53861\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"355f34a5054f0689\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"01b29dc8dd712824\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"4e8e4cf87e82f83a\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"57e2de179e006c1f\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"efcc12a10d6f7213\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"221a0d701310faac\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"b3b7827d030045b3\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"6f7bef224b256ab3\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"39ee2114fd87836b\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"98a0c0f04141e683\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"9dda181e2d6169dd\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"3e3078a6bf83dc07\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"c0c563770ce29df2\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"f1e5ab36c09ab4c9\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"dd15a42c433df79c\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"b6d0b68b3e0ebf65\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"9f9f2271fb936c77\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"70ed36e05bf2c10b\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b4b1e201870665d8\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"202d9add8e96ab74\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"ed97fab26d62bee6\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"5d919e4f0a45ba87\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"b3c74f1d6738d61e\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"9bca6192ea2c3fa3\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"9301acc276909f13\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"f48d1146caf30094\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"d6aca3892415000a\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"a8fda22b1ee0825e\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"58553ff32a73bef1\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"f362cf156943a28c\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"0edda76f503e2613\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"5dc4c3b0a06d0c41\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"2d25dd916dd8ebf9\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"05e51fb0bf0cb1bf\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"d8c908d22639d296\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"07a893eb67b20127\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"333b689d4e2b5474\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"4a7a5595fb37d223\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"3b4f11c138561622\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"be2a9990750b5d5a\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"6b11f00529f1150d\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"5eef796711702484\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"554360d2360e2cc3\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"8c527bc6cf1ae5a6\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"3d3f874706016a5f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"f21ed73ffd0976d1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"24fa8f14613c5c51\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"34cc51074bd6ba3b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"6563de52457538f2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"d46fea2a4e1c6707\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"8cea786d247f0e21\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ddc5446d9e8bc565\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"bc5582ad5d00bd2e\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"a6e09444e8588d95\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"fe629347a8a9caed\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"d7ef51838fc98f64\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"dad7f0479239051a\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"ea997e541e751166\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"b96c8a19688cefa0\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"2bb5fe4308a90f60\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"99a03d216152e136\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"a2c5aa5519335c40\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"25e7487c0add96b6\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"09327b0d1a4da4fc\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"204cdde8c160f067\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"7aaec4238af5b6c6\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"5a15accb4b4e896e\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"e5ce67d80bd28b12\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"5136e8be4166e16a\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"b205e3d8ad4ce93c\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"7c62200d6547af28\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"4ed3ed25e414f486\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"bd11099a5d83c314\",\"/knowledge-medium/src/plugins/tables/index.js\":\"eabdf55f130fee6d\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"e8d3d8f04fdc659f\",\"/knowledge-medium/src/plugins/tables/model.js\":\"9fa760383f437bbc\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"797fdfc9e2e7918c\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"7aaaac46119350ee\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"f34fecf094ca25ea\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"47c39feae5d8025b\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"3901e289247d57fb\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"da73df0d265d0554\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"143063bfade8edc7\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"dd1564ad9d770033\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"3b0bbd97d5a5706e\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"74dcd2467165af76\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"f613d26c24399762\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"e6e5c1b1572ad557\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"7f08e7a78deefa99\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"cb0aae03bb4f0039\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"79d8b0c450a165b2\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"ad235e21c7759297\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"050b5c270ecd5711\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"34d1397f08b9fd15\",\"/knowledge-medium/src/plugins/todo/index.js\":\"9ff6fb746b68a718\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"31c81cb292474908\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"9c8ad39f278e7507\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"5c588bdb70cc59e3\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"0d61bc0e5b50c38f\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"5672135e7f3e0f5c\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"bf9df1a86742b32d\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"4e48eff100f5ae29\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"8ecbfc23439e52ea\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"0a6e55d9553c8c66\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"0611d4c7ca80c83d\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"02c879e9cad76bf4\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"ce3c7a67e8d2bf95\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"a74360c77b2bb599\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"c1e14d6165f7c9b8\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"334b3da55f4aac69\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"e49356eb7675bbc8\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"28ba3654a79182f2\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"45f9e3d4f28b1357\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"ba33b49169f5501b\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"30060481132ec82e\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"2255c723ef1d6812\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"85c1ae2e1b1545e8\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"17d054561617b2b4\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"995e1f7606434ed0\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"22e5bfb5bead8846\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"05983b50de111fd3\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"543bf093fe5a513e\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"54c71d2c8d0c544a\",\"/knowledge-medium/src/registerServiceWorker.js\":\"cc13c22f198864e7\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"9a1c731798bacdc6\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"32630f1483fc0516\",\"/knowledge-medium/src/services/authStorage.js\":\"6ef0ec8eb196e018\",\"/knowledge-medium/src/services/powersync.js\":\"18bf043c08153be2\",\"/knowledge-medium/src/services/supabase.js\":\"271cf6a59624a01f\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"cf315d2aa7d5ba9e\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"f6c8de7dca869cfc\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"f1e10dd5b6b79853\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"7837f4ef2d28144c\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"1dc76329d694bbb8\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"15898b36dd0d5093\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"19b04ec89eba51cb\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"6b889a97ffe58867\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"a2270b36e1d141e1\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"ce63f5f64ce2e1ef\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"e3979a45c4e9844f\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"43df164a2ea2a8bd\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"f9dff4792e3dafff\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"5a6568c952f03cae\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"936f80df13ff3205\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"54bba655c014479e\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"f465b91e661ac2af\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"b02f6b6450827488\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"89d8e85643623178\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"273989e3093ba97e\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"5b217dfd53aab65f\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"efb9a6ee80fd6b6a\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"b3c7d220b4ee7fce\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"62bde7c88fdc3500\",\"/knowledge-medium/src/shortcuts/types.js\":\"bc9de4083ab2b3bb\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"00c094aa62785cc6\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"04d83b257a542b70\",\"/knowledge-medium/src/shortcuts/utils.js\":\"ff08722025aff39a\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"08f29e1149ffca42\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"5fbd50c1f870c435\",\"/knowledge-medium/src/sync/byteTransform.js\":\"d8b5ab148b5cc734\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"fb7601f667723d8a\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"10679bbf589c2060\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"e0678cf55664282c\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"815348914ef713c5\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"a81110bdf275bbfd\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"ba6e3d57b7f55ba9\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"9668af42435cf2e8\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"6a1d67c9f3c22f01\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"efbba3ee851f8d37\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"4aa0eac41a92cde9\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"77adc5e828f45961\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"80c6833b42b91d55\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"beacc81220895499\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"ec654c7a5f23ced8\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"bf322860721bd3a3\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"94dbef01d718f74b\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"165d404532881bd9\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"89a789d413574539\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"ef22dbbecdfab4bf\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"5a07e66522e514e7\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"513cfc03a7f7d961\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"ab7749ee662b748d\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"d92f45ca330b79ba\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"fa3d6106e39ae5b5\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"27603cfe70114dc7\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"f3c89b6b8f92f451\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"30726d1dd4603322\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"bda58d461bc9cb9c\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"0a443743fe1d48f6\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"556482fa6ec3e3a8\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"f3db962bc7138927\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"cde11e247405e131\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"eb78c12edd42955d\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"b07c23c25371b6f2\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"c335d05fe37c61d4\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"eb96325cdd4b4e8d\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"116d9d27260a0f98\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"d656ab6696752fdd\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"e1a002065e66a417\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"ae2b7582dec59745\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"7f204a8dc59827eb\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"3df9dde533233390\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"16b05f8079f84871\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"13c27fb85cfc721e\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"033a2c06ad584a52\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"f1570943cd28e56b\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"edb6200165e9cd87\",\"/knowledge-medium/src/sync/transform.js\":\"acd885e5df886332\",\"/knowledge-medium/src/themeBootDefaults.js\":\"e2811a8e1afd28b9\",\"/knowledge-medium/src/types.js\":\"6a2b97a7b21ad5fc\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"3cf8454e1f7c1fa7\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"640148fde8a24c5d\",\"/knowledge-medium/src/utils/array.js\":\"3b84c4aa67e74717\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"7c5ed27a0e188bc3\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"84546dc9c5b3218c\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"34006b2ba539cbc0\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"ad8506d31b9aebf0\",\"/knowledge-medium/src/utils/callbackSet.js\":\"8af2105e85206d46\",\"/knowledge-medium/src/utils/clientId.js\":\"91d7e19e6268ca9e\",\"/knowledge-medium/src/utils/codemirror.js\":\"3eb46214799318c0\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"a32ee6b824da4e85\",\"/knowledge-medium/src/utils/copy.js\":\"8dbef2b63d79ec24\",\"/knowledge-medium/src/utils/dailyPage.js\":\"df7eeb837ddb8866\",\"/knowledge-medium/src/utils/dbForensics.js\":\"7a824135121338cc\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"13941c7aae0535b1\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"d5db8449ec43e9e8\",\"/knowledge-medium/src/utils/dialogs.js\":\"2a7c434e302bec2e\",\"/knowledge-medium/src/utils/dom.js\":\"18033784d929b951\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"1f9f8ddf5947618c\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"ccf17c97b4d0f6b5\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"9d453d418927335c\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"82a331928f5ebb35\",\"/knowledge-medium/src/utils/flipSlide.js\":\"c8d88230865e99e0\",\"/knowledge-medium/src/utils/fnv1a.js\":\"7ee4262a997b6eed\",\"/knowledge-medium/src/utils/formatBytes.js\":\"b5abdc30267909b4\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"9bcdc6103ad3a967\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"9cd95b443b4064a3\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"72ace1c376d7d5dd\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"5d86c26caa1962ad\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"ef2bead90c219549\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"87b5bbfb2c75bb87\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"e3bfa14613b6c5a4\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"c021c6896a94d601\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"a1ff995079a5ef28\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"2e5f680f4ce78864\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"dd1025bf04c2fa34\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"dff8faa7ca02d96d\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"cd02a96703d57f79\",\"/knowledge-medium/src/utils/markdownParser.js\":\"97a2dc336b998fde\",\"/knowledge-medium/src/utils/memoize.js\":\"83445ff14792a9be\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"8b1313451895dc88\",\"/knowledge-medium/src/utils/nameList.js\":\"f6780332ac5bd51c\",\"/knowledge-medium/src/utils/navigation.js\":\"0f616772fced3b91\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"5533120ac4be7e00\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"76770178c6ae6b12\",\"/knowledge-medium/src/utils/panelClearance.js\":\"29ca3ec8faeda115\",\"/knowledge-medium/src/utils/panelHistory.js\":\"86e88b54cc31ceee\",\"/knowledge-medium/src/utils/panelLanes.js\":\"9ed1e45d7c8156b9\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"72ea10d7ad956e31\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"5e02060b5eb1b238\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"888afcb84b5b8336\",\"/knowledge-medium/src/utils/platform.js\":\"5fab28547540d0c5\",\"/knowledge-medium/src/utils/pluralize.js\":\"ecf6a18af70c9574\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"8f8282e2bddeab09\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"029874b474478659\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"4647f9aad6ca331a\",\"/knowledge-medium/src/utils/react.js\":\"3dbd84572e1d1fa4\",\"/knowledge-medium/src/utils/relativeDate.js\":\"d7604f686dc4291a\",\"/knowledge-medium/src/utils/relativeTime.js\":\"79433bfe6ca57b5c\",\"/knowledge-medium/src/utils/renderScope.js\":\"65443d27a435b091\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"8b0b7b0497124754\",\"/knowledge-medium/src/utils/routing.js\":\"85a55a95b35a44fd\",\"/knowledge-medium/src/utils/safeMode.js\":\"e47953191e2f2432\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"8439a522c0758fba\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"7dcc01c987acd458\",\"/knowledge-medium/src/utils/selection.js\":\"f0d6b290ba7da06b\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"f21dd3c299c5a978\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"b19ade9ba2f1191f\",\"/knowledge-medium/src/utils/state.js\":\"0c3495a6c5c7a6cb\",\"/knowledge-medium/src/utils/string.js\":\"bbcdda616a746701\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"ed58baff6780b9f0\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"148f698281b37600\",\"/knowledge-medium/src/utils/toast.js\":\"685df3309c301d4d\",\"/knowledge-medium/src/utils/toggleStore.js\":\"c7fb2fef9b902f1a\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"e37bcafe9a1b034a\",\"/knowledge-medium/src/utils/userActivity.js\":\"d0bee84e9b0512f5\",\"/knowledge-medium/src/utils/viewTransition.js\":\"c76ba646b9ee0c2b\",\"/knowledge-medium/src/utils/viewport.js\":\"f82e3e4f4ed097a7\",\"/knowledge-medium/src/utils/webLock.js\":\"290b7f779b5049ef\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"047e92bdf6bde4c1\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"47aba334a9e16a2d\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"17d03c7a48a12794\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"7f28a8a6f30a5031\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"bab03f2e20a2d501\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"cd9a34f418b73549\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"0ca64c55b9317c55\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"e80134567eb1ba1f\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"619ce5151b32b076\",\"/knowledge-medium/src/vendor/react-dom.js\":\"9063deead6331d2c\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"da555b574c049190\",\"/knowledge-medium/src/vendor/react.js\":\"137c547191b40b81\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

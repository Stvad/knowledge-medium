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
		buildId: "c1d3902a43a6-5ccd523b",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"f28e28d874d9ac7a\",\"/knowledge-medium/index.html\":\"f28e28d874d9ac7a\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"aecd838431901431\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-BGgvIrC-.js\":\"07b448f3a5ff10f9\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"f4e8861ee05a832a\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CLiay_ME.js\":\"4111a1b6a2eec21d\",\"/knowledge-medium/chunks/FacadeVFS-DQkjjaMa.js\":\"c48bec33528ab9e4\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BWRIS5xj.js\":\"623a20a0fb91f707\",\"/knowledge-medium/chunks/MemoryVFS-ln5kbDy4.js\":\"a4b2d177a98865b1\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-udaGEaBd.js\":\"a564670394433980\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CMuSlaIT.js\":\"d04fbf27a650ce95\",\"/knowledge-medium/chunks/Preview-BDHNGUTj.js\":\"88e85157f1c050a8\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-B7FDT3mq.js\":\"8444a6c666b0e4e7\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-DirX_GnA.js\":\"1383645ae0dc7c7b\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-B6flY1O1.js\":\"5c204446d3cabf65\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-B9zI23hX.js\":\"cd53f108cfe8f23b\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BF58ifRi.js\":\"ac722906b84670ee\",\"/knowledge-medium/chunks/react-Bgk3N9zF.js\":\"595a4fac5b4a4a3f\",\"/knowledge-medium/chunks/react-CCMrpfSl.js\":\"d7872a89e8f40e2e\",\"/knowledge-medium/chunks/react-Cp1DtK8m.js\":\"db90c4907f9bd066\",\"/knowledge-medium/chunks/react-DRfq3Iln.js\":\"6a081cce44985621\",\"/knowledge-medium/chunks/react-DfEK1n06.js\":\"25830dad3c5777a8\",\"/knowledge-medium/chunks/react-DubMAC-1.js\":\"7ddbf0d8104653b0\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CsH-OfS5.js\":\"f1c5a72742448e86\",\"/knowledge-medium/chunks/react-dom-server.browser.production-yjnPls_f.js\":\"e85479d39a540f30\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BDyi6O5d.js\":\"966dce4be061881f\",\"/knowledge-medium/chunks/react-iiuL8ukB.js\":\"f0c2c49ce6de3cd5\",\"/knowledge-medium/chunks/server.browser-Cv-xrIpX.js\":\"a5d4ee8dabaa2560\",\"/knowledge-medium/chunks/textarea-Be987aO9.js\":\"fc29c15a1fb36d66\",\"/knowledge-medium/chunks/ui-BL1Smnpr.js\":\"1ab208fa393b4c7f\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"79e4b3c7763ed296\",\"/knowledge-medium/src/appUpdate.js\":\"242c94d67fdf25ba\",\"/knowledge-medium/src/appVersion.js\":\"edd53cc7ec27ccaa\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"867d33b5b7b1dc41\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"b4276edfca2306bf\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"f5684fd43b8013d6\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"f1e01982dafff1f9\",\"/knowledge-medium/src/components/BlockComponent.js\":\"1074808617fd872e\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"cd2c58a74d99884a\",\"/knowledge-medium/src/components/BlockEditor.js\":\"cb4316c67376382c\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"7ebe277328e8dde2\",\"/knowledge-medium/src/components/BlockProperties.js\":\"480ec7b80bfda1be\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"f495742f521a1536\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"2f5b3bd036a85598\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"d555b70f0ba899a0\",\"/knowledge-medium/src/components/DividerHandle.js\":\"cdef2ac54d70b904\",\"/knowledge-medium/src/components/DraftEditor.js\":\"e208c155ad4e400f\",\"/knowledge-medium/src/components/GutterPill.js\":\"f1dec4d5eb4304b4\",\"/knowledge-medium/src/components/Header.js\":\"d0170737185dde7f\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"337d702582295c4f\",\"/knowledge-medium/src/components/Login.js\":\"a97167545d56ee73\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"56c679ae9cb7e4e5\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"cf55b3980260b30b\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"cf678a658ade737e\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"e05464f84e7c10c1\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"7f718f923ccb8615\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"16eecfa53d0117a3\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"0be024bade2e743d\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"4d2de3ee6731b8ba\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"52ec01dc50aa3606\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"0ded6c4206d04833\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"b7f8afbea0da80d4\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"38c7f98c1f9d1499\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"72ee1c132b4f2ad8\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"12e30e7ed0dd3075\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"c633173734a62f29\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"a712d5a64acf0191\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"e9f11b59892a92b5\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"6e412a3e192de879\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"c96c3b6f07cd22fb\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"d2cbd302aa943942\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"2dbdb104163bb12b\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"c22b8d1e852abdb2\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"6e08be829f9794a4\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"22bd2ea1ebd51322\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"ff7c5dfbf3c885c3\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"5d36c8bf9cafc84c\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"893c19242ade2700\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"735581582678fc66\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"663b7a6c6c2103c9\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"db5d7ebb50377473\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"416181d775ce57c2\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"fa41d9eac444a7c6\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"932ef4efa2a4ca73\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"be201a59f6d25674\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"1b688f4d539b10e6\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"c987e8e2eb1bca05\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"6acc494827880299\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"d7eddf7db8761a69\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"693749bdc1591aa1\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"72b12a9af0d405f5\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"2aab1346a97cd529\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"329295fc8954e25c\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"176e9a88a9b06b78\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"e02e68c63bcf26fd\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"9b62595b9a309d8d\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"b1f26d3af8c12fd7\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"be01692ad9a2abfb\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"9a2f31b6376c3569\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"d847fa80ed46b69a\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"d2ebbf5346328055\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"39380f4bd61476ff\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"0c6f1bc4579c9bf9\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"670c5b181cc6228f\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"c3f23a2b2918bf31\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"1ef279ec881d41e9\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"aca875896a8ab10e\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"6a574d2fe634875b\",\"/knowledge-medium/src/components/ui/button.js\":\"6d5c3841fb50702d\",\"/knowledge-medium/src/components/ui/card.js\":\"de5ab7ecdc9dd400\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"a613916cd4c3cf13\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"98f1377d5f6e4132\",\"/knowledge-medium/src/components/ui/command.js\":\"74cac23daf54d3ec\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"49bb039525f791db\",\"/knowledge-medium/src/components/ui/dialog.js\":\"b96d7eae52f6087f\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"4ee15023114e6f0d\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"45dd1f52eedc9674\",\"/knowledge-medium/src/components/ui/index.js\":\"e07ac119b9a11e5e\",\"/knowledge-medium/src/components/ui/input.js\":\"6e3097a0f06b638c\",\"/knowledge-medium/src/components/ui/kbd.js\":\"a825d570f5f85c34\",\"/knowledge-medium/src/components/ui/label.js\":\"bd037c66a036390d\",\"/knowledge-medium/src/components/ui/textarea.js\":\"21a3c1306f3e9fa3\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"4276e59374d4e122\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"0c4644e704fb5142\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"7ce02ed0c963fb41\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"1729e1805be4be5c\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"54c418a3565c255a\",\"/knowledge-medium/src/components/util/error.js\":\"c9e42866495ed281\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"258c8729ae2e91e1\",\"/knowledge-medium/src/components/util/suspense.js\":\"a4c8e2cf006ef820\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"3f3ce41c46cd421c\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"7250f9151eeebbb4\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"76a2f0bbed0127c5\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"30c2aeceb1a62ee2\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"82e663bb88726010\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"1f3b9486856e6da2\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"225dd0c400794bf7\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"80bf7af76c0f59a3\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"0aaba61b1123a09e\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"2d6251c23e3c00f9\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"d8bc0bbb39e3c915\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"e2fda4e960f05910\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"291c185a8dea4f27\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"722a07bf38d6e29e\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"623488ca6fe2ad04\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"a39c46b4498dfec9\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"da6522eb9c64e38f\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"3d38d471ea8fe948\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"1872a3da23be7b8c\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"f10752e302cfe1b8\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"7a49fbcfd7349f20\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"3ddaef8ef74f6c76\",\"/knowledge-medium/src/context/block.js\":\"406e82ade9c66aea\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"85085ce9f7c32de6\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"99ef6d12f119ddc5\",\"/knowledge-medium/src/context/repo.js\":\"702992b892df7c1f\",\"/knowledge-medium/src/data/aliasClaim.js\":\"0dbca216a9c60cc4\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"88893799eb68f58c\",\"/knowledge-medium/src/data/api/blockData.js\":\"9bf9414e7202ce3e\",\"/knowledge-medium/src/data/api/blockType.js\":\"94f1f7f75a86b253\",\"/knowledge-medium/src/data/api/changeScope.js\":\"790edd54529ed7dd\",\"/knowledge-medium/src/data/api/codecs.js\":\"32a4c106aa199d13\",\"/knowledge-medium/src/data/api/derivedData.js\":\"54a9097d30d59c17\",\"/knowledge-medium/src/data/api/errors.js\":\"d65d5658c654c126\",\"/knowledge-medium/src/data/api/events.js\":\"6d11f29320dbee24\",\"/knowledge-medium/src/data/api/handle.js\":\"9a99770d1c2e3929\",\"/knowledge-medium/src/data/api/index.js\":\"fcd22d9d36049f87\",\"/knowledge-medium/src/data/api/mutator.js\":\"fe6e0bcd6de56c70\",\"/knowledge-medium/src/data/api/processor.js\":\"c1ff715d303ad4ff\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"1ac2531b5c8f8d4a\",\"/knowledge-medium/src/data/api/query.js\":\"8e03a632ed5c3823\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"fcbac9c8b77cf0d8\",\"/knowledge-medium/src/data/api/schema.js\":\"9a99770d1c2e3929\",\"/knowledge-medium/src/data/api/tx.js\":\"9a99770d1c2e3929\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"04b4ff8952be56f9\",\"/knowledge-medium/src/data/api/user.js\":\"412fb4b3463a885f\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"3e078eeb9df72060\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"f338ac3927519f74\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"4fd7f1b7f6fec814\",\"/knowledge-medium/src/data/block.js\":\"be82ca14d3399e5d\",\"/knowledge-medium/src/data/blockCache.js\":\"ee1bc6937c1cb3d5\",\"/knowledge-medium/src/data/blockId.js\":\"6d233422e0a06a01\",\"/knowledge-medium/src/data/blockLiveness.js\":\"12ff9c05248d00af\",\"/knowledge-medium/src/data/blockMerge.js\":\"c8a3ea6d71579542\",\"/knowledge-medium/src/data/blockSchema.js\":\"47cb0c2e150b03cb\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"c6da243ccc3d8ea9\",\"/knowledge-medium/src/data/blockTypes.js\":\"bbb5a8fa8ee37141\",\"/knowledge-medium/src/data/childrenView.js\":\"dd013563728541f2\",\"/knowledge-medium/src/data/clientContext.js\":\"b16913c3c561f2af\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"6a97d3a930d435e5\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"f338df2844f45dc9\",\"/knowledge-medium/src/data/derivedIds.js\":\"329a7ae3bb468e42\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"5d8097537d1ea442\",\"/knowledge-medium/src/data/facetBridge.js\":\"5b7502d07ad840bb\",\"/knowledge-medium/src/data/facets.js\":\"9834388072507dc7\",\"/knowledge-medium/src/data/globalState.js\":\"5db07da961c79819\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"388cbae6dac83173\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"e23ac67f69c4de38\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"308b4d28150eab4b\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"1603ab9202403c72\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"be366f73947d21fe\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"f83e02862c180ed2\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"96c4152528c8ecfd\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"e9f9236e6f7094ad\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"e350af796dc4404d\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"4c7e2d8e85337204\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"40a307fb061c794c\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"781b3af59d2700b3\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"52bd480ac1b9df52\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"1985bf04857d1662\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"fc78dbb3b98a82e9\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"ea429fdc8eebed4b\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"7063aeb2b780286c\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"f987354ede633f19\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"6abc3d1723604a2b\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"4a5ab439b5661ad6\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"4484a787387a51c9\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"1b3121da006bf07b\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"a1d86eea9b7ee3c5\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"2d205793915093e4\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"909f59dabdea099c\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"6dbdffc4203e5b94\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"0cdd330523ced727\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"2d7d3b164d2d3f4e\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"9749927933bcd448\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"671ee26a8e5fc069\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"f64f16294cee7836\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"87dcdef461de500c\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"58c097fe06522a37\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"238703a3e821e22b\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"4ed37dc839ad4be6\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"7d767c4b40abcf01\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"8f8799596bc80489\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"50d2dc20c14c8feb\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"e6bd994c96ea9731\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"dded5386b2e16963\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"c5154d9864c40cff\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"64f63fc246c5881b\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"d02327880dfb62bf\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"485c2506bcde30ba\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"9ae329e108a445af\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"df33e5a89ee0bd25\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"941aeab4daf8276f\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"2652d32f5807fa35\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"0f82d97d41fcb87e\",\"/knowledge-medium/src/data/invalidation.js\":\"78c9475659dafc34\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"9aa9c76d1192b1e5\",\"/knowledge-medium/src/data/kernelPage.js\":\"0e8f09e7f3a22c00\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"a86c875ee1c575a5\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"43ea39363a7758c5\",\"/knowledge-medium/src/data/localDbStorage.js\":\"83f3b693dfd95a1c\",\"/knowledge-medium/src/data/localDbVfs.js\":\"c8cd293d613eea38\",\"/knowledge-medium/src/data/localSchema.js\":\"13a491406d674474\",\"/knowledge-medium/src/data/maintenance.js\":\"e79a8fabec83f2c8\",\"/knowledge-medium/src/data/mergeProperties.js\":\"255166e3b5333f34\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"aae5a5e43632d1cb\",\"/knowledge-medium/src/data/migrationsPage.js\":\"78b8429128d99dc6\",\"/knowledge-medium/src/data/mutators.js\":\"34a5841419e8b40c\",\"/knowledge-medium/src/data/orderKey.js\":\"017afb62b0ddc9c6\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"850b4896062510cf\",\"/knowledge-medium/src/data/outlineSurface.js\":\"976d258a5a8d29b9\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"43cb4d716b160852\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"f8e0ebb0a601e39c\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"cf36da45cde0de1f\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"40281f26cbf89d79\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"2c048d3d3d0a9679\",\"/knowledge-medium/src/data/properties.js\":\"262fc7b0ab20fd18\",\"/knowledge-medium/src/data/propertiesPage.js\":\"ec73b005e84bf44e\",\"/knowledge-medium/src/data/propertyChildren.js\":\"47a3eebe69d8d84e\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"1de0774c8fbef7a2\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"1762f82935d1c343\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"6111dd6f9c942622\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"adb748eac27d7dc2\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"a0affde6d2aa11ee\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"2d99300847da56d9\",\"/knowledge-medium/src/data/propertySeeds.js\":\"e952250da98d487a\",\"/knowledge-medium/src/data/recentsPage.js\":\"ab8c108abc31dfbc\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"d015f7f68090e615\",\"/knowledge-medium/src/data/referenceBlock.js\":\"33580395dad8cf08\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"2364fb7394abcf16\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"606a29b6214ab53b\",\"/knowledge-medium/src/data/repo.js\":\"6645e5f8bf80ceb0\",\"/knowledge-medium/src/data/repoProvider.js\":\"5d728c936a498bd9\",\"/knowledge-medium/src/data/rowProperty.js\":\"9793859d6ed88a4c\",\"/knowledge-medium/src/data/searchFilter.js\":\"eb553c35fb8c623e\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"16efd134a78e0bbd\",\"/knowledge-medium/src/data/stateBlocks.js\":\"f66c0ddc2dae28df\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"2b2e3b7e5f7ba892\",\"/knowledge-medium/src/data/structuralInsert.js\":\"5ef94d49f4d75933\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"f703c68da20c5421\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"f0eee8225d435e0b\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"a2dcbbcd583d6fd8\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"ee1ac6f907e877c5\",\"/knowledge-medium/src/data/targets.js\":\"f3ffd59be3317312\",\"/knowledge-medium/src/data/typeColors.js\":\"f1e276a7111e80ea\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"5a8aa7fb8ce0bc9e\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"eecec347aad828c4\",\"/knowledge-medium/src/data/typeExtraction.js\":\"6886f962ff4a58fd\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"4322c4fdf157a1cb\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"31f10b6dcdc37a67\",\"/knowledge-medium/src/data/typeSeeds.js\":\"968fd0c6511e7c1f\",\"/knowledge-medium/src/data/typeTagger.js\":\"034c7d321fd8bf8e\",\"/knowledge-medium/src/data/typedRecords.js\":\"dfff59b4351d070f\",\"/knowledge-medium/src/data/typesPage.js\":\"98b9bf5eebda28c8\",\"/knowledge-medium/src/data/userPrefs.js\":\"84032d6ec03d6f20\",\"/knowledge-medium/src/data/userSchemasService.js\":\"38cb9a96b0f67b65\",\"/knowledge-medium/src/data/userTypesService.js\":\"b690c2457a027b37\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"d7993d87ef0e5904\",\"/knowledge-medium/src/data/visibleChildren.js\":\"c8578bfa99a24ca8\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"e74f67f85b990355\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"abd80cf0ccf63ed6\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"47df2c49e2f47e6b\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"378a209e2e2844c8\",\"/knowledge-medium/src/data/workspaces.js\":\"085d816cf73cf1f0\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"660d3bce4b4886eb\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"b54763f85bcb3e1f\",\"/knowledge-medium/src/editor/atTrigger.js\":\"292d0db24f5e9ac6\",\"/knowledge-medium/src/editor/autocomplete.js\":\"bee4f74f9306be3f\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"cd3624bcfc786930\",\"/knowledge-medium/src/editor/contentFlush.js\":\"c3418eaf649e3e28\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"5e4b818bd1ea01d4\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"214b4e7676176275\",\"/knowledge-medium/src/editor/insertImage.js\":\"98409a7b02de3ec5\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"472a0ab9645d107d\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"4df23da556fe6981\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"2c15d907ecdac84c\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"7fca0b9f20d3da69\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"db5efc9a710b6a9d\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"4a24b78b763d2696\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"a48c99e38c462385\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"dee77da3cffb642b\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"0e372c74c54d158f\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"7a6ac80048898ac4\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"5ec8db08ebc792e1\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"2976adbbf1264ebb\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"eafd7ae8fe5aa78f\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"4e8680de001bc75a\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"323330af98b67a37\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"cfebe9e4a480efbe\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"c7e5801b22ed81eb\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"6519e329e099cc3b\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"1915deec8c78c518\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"7124ab11677db398\",\"/knowledge-medium/src/extensions/core.js\":\"d7967c1a50581284\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"542d964eba3ef04c\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"773318d25d13b57b\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"b9c0d4650408dade\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"5e734c0ae8bc34e3\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"1d51d0b4135845bc\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"066ee65de018c47a\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"5354a987998308da\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"f0267d62db270d0f\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"f6475fbf86a16242\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"01d704c2578f2bbf\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"3c540c0c311b4adf\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"37e28ce0364fb6bc\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"0eee0d581d93df2a\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"b41627a5523faef4\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"d967d99a288243a1\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"c2f3fbd3a51bc4e3\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"a4ec4b471d683a7a\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"1062cbe9d4daf398\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"5eb1eef69de67024\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"a6aa9d5afa3df45c\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"6260f76f583a240b\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"8a2b66ee9e722cea\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"1ac3786e898aee54\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"6ba260ad079d09e2\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"e58c810f518f7e68\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"0f065494d5827682\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"f11cef4fc7b46aa3\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"e4b9f2aed4f9fa15\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"3d421c76118ea17a\",\"/knowledge-medium/src/facets/facet.js\":\"a3906131f24960e7\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"3b6f05dd7e04bf82\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"1196a66e0262e714\",\"/knowledge-medium/src/facets/togglable.js\":\"d362a263b7007eb4\",\"/knowledge-medium/src/facets/variantFacet.js\":\"363be5783bb31e75\",\"/knowledge-medium/src/facets/verbFacet.js\":\"fc712bc07b093c93\",\"/knowledge-medium/src/hooks/block.js\":\"5d7b58e995d702be\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"147fedadee4b2c59\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"5fca5022e87af0fb\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"52a74532c3924db5\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"d2de52feaf29a1b5\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"934027024a9712fd\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"c007326aff036fde\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"c111becce564c227\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"96821701bec7c5c5\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"d770ffe4d639aea8\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"0722bc8be41deb9f\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"8eba8a38291823c9\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"933a1b623af8edb7\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"a9f76ad5d12d89e1\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"6076b4ad0da518c9\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"3ed901541962842b\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"ca96d69464163bb8\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"3b439587ec174b18\",\"/knowledge-medium/src/lib/utils.js\":\"b31aa51fa3a01752\",\"/knowledge-medium/src/main.js\":\"ff6db91047d72cb3\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"606365698deddd3c\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"4e4d451a2b7df8ba\",\"/knowledge-medium/src/markdown/context.js\":\"56ba799d102ea2cb\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"898bd3e19d5b2fbf\",\"/knowledge-medium/src/markdown/extensions.js\":\"6dc308bbcde28d75\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"502b40bf1cf24e8d\",\"/knowledge-medium/src/minimal-editor.js\":\"cced089c6fe668a7\",\"/knowledge-medium/src/paste/armedCut.js\":\"c655b168c0dbf56c\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"46b5bf1a7e9c4511\",\"/knowledge-medium/src/paste/clipboard.js\":\"709e8db0c0245d51\",\"/knowledge-medium/src/paste/decision.js\":\"6456f77613761cc8\",\"/knowledge-medium/src/paste/operations.js\":\"7d365372f09c75be\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"0997015aefbab3df\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"c9cbec958fa1633a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a6756bc00df499ec\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"2adff355f4f8f2a1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"e77dc8f65ca31da5\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"b15ad6aa073f2f48\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"2b41a1296c6b1475\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"7e4d72808c987d10\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"a5fd9b3cc564e574\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"a8299439f4ae9e6c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"5aa8be1691cb2eb7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"ea3350603b145c3c\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"13551f359f6a4f2b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"2f88aff8847e9bfa\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"41547310b63e5774\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"80f5486eabe68975\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"5295f38123fedd58\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"6887ce2a4af5b51e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"d552bccb296625f9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"d202db2fdf09cf37\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"a98ca9e0cc6c9286\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"83c550f9fee66f2d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"531651d8829e135e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"4969eaaf4d14903c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"3b4565ad18fb7c99\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"d9fb713ac62ab2b3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1d3f47716b6b003b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"c97948d001531c64\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"f50a4db208322f77\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"5db4f2169a5820b5\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"107748c2b8dfaa1a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"2cb10a8ea264c82b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"07d17bfb116e891b\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"5ff7e8002e5bf568\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"2db0985ac23c6bad\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"bc94ca6f300162f2\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"5860feb339e4b44b\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"457d33fa1b390dc4\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"204a254adafc059d\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"03c08f806dec324c\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"c23a832e1358aa5f\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"7b9ce8a8ed12ef20\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"a0eff7891946b57a\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"4825ef9fa9249deb\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"47d2c29cfd2e19a8\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"1616ae427c863550\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"8aa53c8127e1b721\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"b2bdf19099693e42\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"ee884af6342fed03\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"e52140ba59aa596c\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"84a5ef72d348630d\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"58dad450f740962c\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"c072a8737dc391d2\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"3a765a2069ef873a\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"8e0ebde5bdaf34fa\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"e8ed0f3810fc2e00\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"a85db025990f061b\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"0d7bf9cb810301aa\",\"/knowledge-medium/src/plugins/alias/index.js\":\"79d1ea5b26fd9891\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"825c60af0d447293\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"780dc2341376a3a5\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"0b41c42208c71ceb\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"1fc0a616b53fcc78\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"94358c71d4c29f0a\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"e74dd8c215a4baf0\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"1b3585244a7ee7b6\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"1cfbda9746c3c2b8\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"74f10b2632e316f6\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"2905460e7c5d7de8\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"304311bb9a34c1da\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"1be59f6e5ba26b0f\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"3665c52716622629\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"8435631841661749\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"9a71120b5fbe37c1\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"0902c81e848231cc\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"bc1e7280f9632728\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"197fd127789c1182\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"07179cb088e6a36a\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"73772f667f4508f3\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"4f2044d2ce58a595\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"2b914395dc30a36c\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"302773bd62ee92bb\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"454f955f3a5f09d3\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"3697eda8306e1ea4\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"63de261117696024\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"79c5f78ebc58c3e6\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"4a971db1551c7446\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"aff62463a3f2b886\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"8e6c0e90fb2813df\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"5659d4bd08eee0da\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"1c0fd9b58c697fe3\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"4a7330890b2f7ec9\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"ff8244fce57f0bb7\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"b336ef609297842e\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"238e0f3780060ab0\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"a6750cda750d1305\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"f71d07799325feea\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"f0d0f3929fc1e563\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"fa7237b79fdceb18\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"4c5b2dd5ca9f5cec\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"0d1403016d015f5a\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"a9804a8fbf571aca\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"ccedf8b2864fcdce\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"6e2bf45fbac41646\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"cb087e2373fe0a82\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"555952c5c54e2569\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"4a30f21366e6a10b\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"8f4e730eac4fdc35\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"87b223c76c5a773b\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"d99d04556505d6ad\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"3660a79f9388f267\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"c40418ee8674d616\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"aabac1c87250ee86\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"fa7f20c3a44a97aa\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"349b4a305d75411b\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"360c8a557a0b6c0d\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"ec50778577339701\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"6c70128645b0d814\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"f4621389de6d8720\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"bb9846c34968d86a\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"b226ef684d276537\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"3b302024db4510f2\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"0388a65a53f1188f\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"83e3e13ae02ca99d\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"aeef1eaa2a40fc53\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"8444338a59b54db4\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"8db68f07e7113419\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"e72c20f303db1ae8\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"9c63dd08c8144627\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"e1ea1004be665538\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"81f45fd41a300e30\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"cb0502289c092e94\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"c5570977c7e3bcba\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"6a93322bdbf32b9b\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"75925701758a4532\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"9192005994470633\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"24d88693f20a37c4\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"391b50a5054b036d\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"aa6d109cce2e0cb4\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"a0d3f3ef87a1b32b\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"835ca315eb632425\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"929cd0504b0d266b\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"2b3593a15b08f3bc\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"494d93acfcfff543\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"4060bab8d47df07b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"bf5444c3eeb403d0\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"c81c36136482ea37\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"16d9077163111557\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"e0508a3766171c88\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"d8878bd6c33b173f\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"1a3c4f0acfef161c\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"afb26ab874387fd8\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"ed1684265d287fa8\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"f4134980d03090d4\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"a9659c639fa2a5b3\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"0c75bcccd38aee1f\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"9c2ceb813b9f5b07\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"15e3c821bb5eeeee\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"4ba806029a648088\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"70691ca1f4a932e7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"7a2df310e96c0a25\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"b557ebfd998d4a89\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"d8ee6ecb89e9df98\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"dc0b70d23910a8df\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"8e6a390eee4472b7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"3f260c38aaec14d7\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"5240b2531215ad8b\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"7fc21fec019bf1be\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"f8f3a47136452313\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"275596279a629c20\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"439582376d4b327a\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"fe583241d27c7d2d\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"a20f75dcdc60b6fd\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"dfea51ab0894cbf8\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"9c85a6be40e813c9\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"0c27aa0a6c7f8fa4\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"318024f3ea6eb2ce\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"d4e3a6a688264918\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"6b42ba8c67483c62\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"d943108f94eabde7\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"dcaef255a754ddfe\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"674952dd5cb495b8\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"0a117c02f922e385\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"a85ec33cffc7aab8\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"355db79f04aeaa0b\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"1f03cac46fe93ec6\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"c61f2632c4f3ee35\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"b5dcf9d809f9c31e\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"e01d146af74d478e\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"c4a52b9ac9d2edd4\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"ca134b51c1c33454\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"3db32c38e1856fbc\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"1299592e89e79dd3\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"43f57fd3dc1b5924\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"bbe177b3b3ac4d55\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"8e767323b4bfe3e6\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"80e3f3ed3628ce39\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"f70582db39df06ed\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"684bd601b8e611a3\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"50f7402833afacbc\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"2b369f1b53552765\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"96ba0590c954dd30\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"1db2811d3c4287f6\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"a4598208f146b3f8\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"4e66cfe5a85ed2de\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"1be1d31f930d0144\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"403b19d01b99c306\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"219373515d37d2a8\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"5d6992383623ba2f\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"92786421a3d4d0bd\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"1fccc06ca6379d8d\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"782315cfba8a3633\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"b2fb38f8cc5c37c2\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"61614faa21737ed6\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"9d4b837279e1b6c1\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"5fb80c1f21be61cc\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"3e04db27c5f0483a\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"fddcbebb290c7bb8\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"70928193fc809d07\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"b33caa521d858fef\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"480e0413c9bce56c\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"4804e1c91bb06605\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"e15f1796008631a7\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"235d38926e1c46e7\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"3dbe18e535cd3f52\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"40565993cd4ee971\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"8c03c2eb6bdc22e7\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"807ae16ebf8030d1\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"316f3c29f320dd10\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"b6bfc4bfb43b0e01\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"c35f4089f16ae178\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"d15d7920b9ed7091\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"6f3759a0b9001d9e\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"5a81f1a49b3cb8f3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"0dc0836babab2e80\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"00b41e489965552b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"d8a71e777bc023ef\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"823d0ac2ed51e8b1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"01608ca2b2a6fda9\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"eca88d4b0d04c821\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"8e034a3bde5ceb9f\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"a55e4e2293f12150\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"237fb3b94a487359\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"68a3cbd249df150e\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"ec889fe242e2a578\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"65261ef6aaa715b5\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"294b44f6e0acd5cf\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"134b47de6727dbbe\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"9d7fe761cd8125b1\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"5e746e335afc1127\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"37f9df51d497491e\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"0865c935b4b18112\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"97552c0be39146ee\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"52830eaa2e816cb2\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"c796514a6cbaa48b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"4a28dbbcaec0578d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"752f012f8405a740\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"f674b759b4a87108\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"a980dc7769b2b1cb\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"194564b451d1164a\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"ab5a0ba3f9b9dcde\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"0bea06a38fddee65\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"8926e5c10e373408\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"903fb444186abff8\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"20e7a6789b5e92ed\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"f69ef7ba5b47ec97\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"ba9892464545a97a\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"52253aea0d5548a2\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"de1f6784fbb8b197\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"1e8b5ade8eaf6a7c\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"adaafaa98ad3e5c9\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"e3dbb52f256610fc\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"aac0be4a349ae72f\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"4dbd31cbc15ba3ac\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"4ef0aebf37dc73a0\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"a604121127d9334a\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"fc60c076368ccb5f\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"648a78bc0a070ce2\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"549cfdcbbfa82f69\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"a1d32012752ccf2d\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"8ace038831b50b74\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"2709fc6ea29b6ec3\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"ed34fd8b7df1d71b\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"b13ab48d31d45f44\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"365c9ca8b93b5e10\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"4c2bd05322ed0dc5\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"3644db3c10a92381\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"cab42054ef70cefe\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"bd4a772522a18e6f\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"d57655c9c2c504ef\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"812bbc7eb2fa2383\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"2b83adf1298b7b86\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"38d39acc27a9b5c4\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"744e6b357368ef82\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"46b5d878d2e07f9c\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"b6f77f54daec8d89\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"254f431fbbffb2e5\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"13cf3a2bd4cd0caf\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"5b1a14fe26eea4a7\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f61514e596833036\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"f7bc7f0b5d39a5a8\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"fff1ca65608f96df\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"e4dbed73cee91d45\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"0d0922316d4206c3\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"774610bf24fb5ae8\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"9b50ab5e97406080\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"8d071ca77f572447\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"56e91af9df2137f7\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"8b805ed4f7a402e1\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"4ce506d89b729830\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"6dfb32dc2039e4fa\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"815a17cec5f56080\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"ea5cc5f32a931188\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"3e6a42b0428c923d\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"65cc14fd19606f01\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"750c47b493d05342\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"52b651f2cf9df6ec\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"f03a35709342b642\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"7efe48f3b148aacc\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"385df50ccc0c982d\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"22048813ddfa8531\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"1bcf6b01aadeec82\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"0b722a8d3a360e76\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"d23b6b302b59c3e0\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"2910903e6c506aaf\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"557bf7a8b48e9bbe\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"12a1e80684b2437f\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"c3b68402ab60ce15\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"1ec9d7d7a56f35db\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"7d23864c81e0e7b5\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"cb19576008c3a27c\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"a0174e012594c05c\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"c1561bbec6c586b2\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"01cab96bba4eb03c\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"ac09ee2a80841d41\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"84416534b0bb6c68\",\"/knowledge-medium/src/plugins/geo/index.js\":\"a53374c22f1c4b23\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"10f46afce4b3d09b\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"82f7ccc377b5fa40\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"892b9265f99773d9\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"eac0576d661f5bc0\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"77bfc306a6bf485e\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"33884bb40d677ce5\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"17e575ed135c4e5c\",\"/knowledge-medium/src/plugins/geo/query.js\":\"80514271e92c4915\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"897290bc01b78946\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"8ad6fad99c78d711\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"7722403e4d8b7984\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"39a720ffbf57ca5d\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"e2e00f437938c9d5\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"9d3a764c46248fbb\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"02f9cebc39042486\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"08c34667771da4d9\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"ad2f598e498c9e32\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d6a9c2384825549f\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"ade6afe9fce4d869\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"c3386af7de2e8595\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"fff2d5188908976a\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"51dc7d0fdec32208\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"3c8d6962fcc331f3\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"f57cb732ef6dd83f\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"36c50cf48a00be13\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"8976fa9d13f4002f\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"a43d2d17f7152f3a\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"b2dfbb88d6b08172\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"d26dd9b9b66a8db7\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"06653c02bf3bd277\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"e9f398fcc0f398a7\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"d576dd2b2769ccc5\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"495a04fc9ccc201c\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"a9185a9286494174\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"a58fd45891e664da\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"5a27e9e2da60a333\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"12c45902660fc963\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"f3190efd9e4d235e\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"46551c16b52f90f7\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"e927808e1c3acb0e\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"48f0431e3d517cb7\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e1584ee3ac1027e7\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"1472ff3958391c2e\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"b51be676a7e50da6\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"ef9c491a3b4d4597\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"b9585aea34d15535\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"b410775d218196c4\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"c71e66da73ad7d89\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"92840f97940c7261\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"505a6dc6ba08d96b\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"561d81ebb4971719\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"63c6998274b54b39\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"8ca2c7d93da95b83\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"cb60f272c41b7632\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"944c06f30d1b0a42\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"250156850db56190\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"00ae358ce2fca463\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"daa7e94f7bd8bf3d\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"c9bc99911369fa33\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"858d71345e5c2361\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"aa856cb4201eaef7\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"8c691cbae97dd73a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"5be1545517596b43\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"963da5b8250c3fb4\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"4813cf41485bf3c2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"dc708141125e548e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"bbeb427b2a195ceb\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"99b46e522502d762\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"819a1cb96b51f212\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"088ebfc0e1111fef\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"ffdb10407b121d9e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"8914426733638f91\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"f560bc08a424fc9a\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"96c97d4c2b4356dd\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"7da340f1ae218d4c\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"86515a5c0d509089\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"8cc6870ea5c5e00b\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"385c5d7e25e834f3\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"dbcf49f4e46419e7\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"48d131ef7e18bf2a\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"e88e9875917701c3\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"848854cb3f05ec31\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"64002d2519f99d9b\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"e317303045c90239\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"6aedc604000e2698\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"715c1ae887aa96be\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"02bee8bb01b4ab5f\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"e6689077ac017067\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"973faf8a0b1a575b\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"02ac9bc4424a962e\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"94daa3eb50ba3266\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"795625e923452fa7\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"e790fc5d14b7939f\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"15b87577390bd4ab\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"f514cd5d8412380e\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"9b9de7bbd702dc5b\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"92e103682fae7a42\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"dde87f0a90779f7f\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"21c1836e7f18bd65\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"e0fdd763bf75eca6\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"fc88b595fcab31ab\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"d5f36ae056894169\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"ada7a97532b144ec\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"67b753e6a162827c\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"6e8101b83ac45473\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"be6a0a30e3a2b38f\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"f8de6c6b78f55121\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"4592a091296e911e\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"f8f4d82247249d66\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"e8855cfc4b1551bb\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"70afba3f6643eb03\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"55fc3c4078b56c59\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"d7e5b1e2207ab189\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"64af008582da1478\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"4402963a88e0937d\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"12f5e607851dcffc\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"5b4f09ba21988af0\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"f50918b7f8ee22d0\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"62ea0ccc418aa5a0\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"8b8526f0b5a3e509\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"c306f8436ddafbb5\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"b3734fce822d834a\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"9b20b781df565475\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"f1e45079c29b4e41\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"86593db3fe88cc79\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"682a4e0de8f279b1\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"48d8708399ae0612\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"698d71b8b70d57ee\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"971992b75b3dbefe\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"9f11cd4b5f8eac65\",\"/knowledge-medium/src/plugins/recents/index.js\":\"fb19f359786a79a7\",\"/knowledge-medium/src/plugins/recents/target.js\":\"abdf925fbd46159a\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"954c33c6dfcd7d13\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"77ca52d0d068a756\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"6022cfbb7e7f4e7a\",\"/knowledge-medium/src/plugins/references/index.js\":\"6f085a426b681b23\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"736ac0a9dae031fd\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"df9ab34c552d0347\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"4a893c0941c7e72f\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"6e5ebb9d1981ef78\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"e84b4faa02db5157\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"ae3ede526d99173f\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"dfeaf7585ebb9ea3\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"035cb38f4101947b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"ff2f23ee42e37b3c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"3d46eece41af464d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"4a52134f1fb8c011\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"1e90f69a5777dfc1\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"46fcda0f88378941\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"7c8519f641596d90\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"cc89f9ec160b8a43\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"e1c27763a760f698\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"278e91f9bd72b787\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"661cea69c4c04e51\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"9413ca22521fd55d\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"e1657fe01f3a1dc6\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"eaeb98b594728e2f\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"cc01bf1128ab9d0c\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"4b7a9885b00c8736\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"f8d9fc1b009671cb\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"cc392f3d905859ac\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"ee5ea772db4e5176\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"e95ebf1391c5b75d\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"de5956297d79d1c8\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"e893ccc5844409c8\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"c22e7de95b3492ec\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"27ee3a67703db005\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"c58807579cbf509e\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"489f9675e89c7b37\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"ce1cbf1a266706e1\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"1e928636d5c14097\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"b47d5cacd7f8fc19\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"7a1081da2df32e9c\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"8e29451d877142fe\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"c3dd2a99580c18ac\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"309b295a0897037a\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"3e17b2b3bae4b39d\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"dc10d4d668983f9f\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"295715589ae11fff\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"688f8e379a51a2a8\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"a6bb2b97da1eb943\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"c2637c6addc2ef75\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"84315b42781df95f\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"f2c68e0a85bf1ddf\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"fc89782f6011b691\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"cfeaa5a665dc59ff\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"4d918bcdaa21a7d3\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0bfd2042c70834ff\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"856e422fd59ebc55\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"702fa64d4485b38b\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"029e03d8fd6202b6\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"835354d7662ebe95\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"1e1f704edb62f49b\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"1780005b6af6dc19\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"3778f74cc30ecec2\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"885a2ea4860b22a0\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"b4916bb06a1579e0\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"902d5777e03d3eea\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"16bffb5a960a63b2\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"76010f67dcb249d6\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"b61c1acb2d80db27\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"f0c1d0d260a71f32\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"b7c57a3f484cfe6a\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"cb7fe3960005cda0\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"c28bdfa44e614266\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"684e9038f00c466c\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"44f5ff37e6e78f28\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"814c1f49e28636b3\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"89f7434eb94297c7\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"a75117663f45f347\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"96d5651d648a3970\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"deab8b7a4341e1a0\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"ec6915fba6048c4f\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"6dffecc058aa07ec\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"f1df6f31f7d17f0c\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"5f92be2c93a70577\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"8e14980793a40443\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"1545d167a96e0a20\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"44d3fcb6732f8168\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"82ea2c3d88fad303\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"8854edb15faeecc7\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"99b4c479c86945e1\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"a4eea537a4c3e92b\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"cc93ac83d5fdd73a\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"a8b1875f41b10903\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"435a736aed25746a\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"097ac9aefddb83d2\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"bf343f4348a67741\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"3a938d1c0d13187d\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"017d99cdbb6508dc\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"0716b5436f23cfaa\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"375b1ad563ad5393\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"480068060707e1ae\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"9764dadabc62c634\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"143ebd691bfd25a7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"36782a6dc65357a1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"9e81f2a357945c07\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"8e90f38777ff864e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"f98ae811d9af6629\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"bc3950ca48127f00\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"ae4c38a874334c35\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"73380949fd24893d\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"8689cb36c3e0b5f0\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"a47ee0110ebbd403\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"2551da1527eaeb1a\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"8e70e6643b0d0e34\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"4fe859bd061857cf\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"7c699a14c7e80e92\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"ba116b1f06fc4e5f\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"5e7617806500cd90\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"07d43768bb814d0f\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"44dc3f6f887195dd\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"b76e51fd4bb8c093\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"02486a26338a7eac\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"e617c2cd5c93aaeb\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"e22acab4c36ce5fc\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"8ac6b4799c279c8a\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"553fb099887b3fed\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"f9d23bdaadde259d\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"ec4370a12faebe7e\",\"/knowledge-medium/src/plugins/tables/index.js\":\"f293ce7114d539fe\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"9d5234a308405ede\",\"/knowledge-medium/src/plugins/tables/model.js\":\"473297a8d38558c4\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"e35f10d87d7c5431\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"a2a5c79674081d4c\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"1e9b65d6ad7cfd0b\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"64d9412d9732ef19\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"a9e9e416fc4469b8\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"80ba86601f1395c1\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"2014fdf6ed4e9fa2\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"563fa647f9addabe\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"211e76592fe290a1\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"432ea92d53054922\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"01f37a20a4683ce8\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"db496b8ada4ac291\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"a14453f3b01fcca9\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"c7c0380450fb3ad9\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"416bc4b3df930c96\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"c4222ae6c3411030\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"3d1d8e7942637be7\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"9e60d1ab9a1c3bf0\",\"/knowledge-medium/src/plugins/todo/index.js\":\"b233786ae770ecfa\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"d1b664f98fba8c3b\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"db273366948e7227\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"2671db8cf7d92d3f\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"1e3925a1ea92e9c3\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"7412f6d782af8baa\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"d1763ed33c8a477f\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"9be4fbf2d68e3dd9\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"c4a8edf2c1d4011a\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"0e1c53c27b0f8afc\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"f3015612e928956e\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"fec22592e01f1dae\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"85f7621573a1036c\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"e7d12376f053554a\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"97bcd52db0c8af39\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"77786cc3943be410\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"adb613dba2cff3a6\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"14d24b4c1d97d995\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"6a592824e27b6544\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"49ab4ff185cfad8c\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"527f7492c6b43f6b\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"00a282fb7f0521ba\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"a239f32d2708b5b7\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"6bd0cf0da53842e7\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"5004fec0573864a4\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"e0083b122dfaa0bb\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"94221f4f84a0210a\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"1d4eecffb9208a65\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"75c6ccc74660276c\",\"/knowledge-medium/src/registerServiceWorker.js\":\"24508db530148e36\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"e28b88c57b8c63f7\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"e4a98e653c0ee206\",\"/knowledge-medium/src/services/authStorage.js\":\"dced511e553827eb\",\"/knowledge-medium/src/services/powersync.js\":\"5120ad40c17321c3\",\"/knowledge-medium/src/services/supabase.js\":\"01e368d6ebd66c4d\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"2c3d3c5a9d956c6a\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"3bc55d7612c8efb8\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"c91f5d717c263de0\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"e8ac07db8bb398b2\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"8d6efe45dbef3629\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"f9fe3f4ad922519f\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"18601d534411543f\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"cb5796a35d38c79a\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"3704168c3bbd1b56\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"a0f8b4bb9f539e90\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"4308d85e9083bc84\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"5bb35bfc680b29ad\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"a405b12f668b377d\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"0b1b33dc68363ffb\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"836cc7b05049bf92\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"8a86c35eb4059e42\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"a9a7366b10645669\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"cb7fccad6bce8f7a\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"d4e8fcd02d79be0b\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"695c5ee3dbd54b61\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"364af1d552b8aaa4\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"db3079f7ec5698f3\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"322867776f7c658e\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"80dc86e9d431ef5c\",\"/knowledge-medium/src/shortcuts/types.js\":\"737ce168df3e367a\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"cea1cfc574f0c593\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"9a92aebf1be72781\",\"/knowledge-medium/src/shortcuts/utils.js\":\"c717966e35e93ecd\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"f20af7e3b969e399\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"2a375d9dca89c3cb\",\"/knowledge-medium/src/sync/byteTransform.js\":\"718ad383237dcb97\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"f366e6f3f7155fa9\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"77ec184085c02747\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"4a3f31a9f4648c5a\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"8304aa719342ddb6\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"3d661b887351012f\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"4574bf0df48fba57\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"470fa3000df3041f\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"1eed440b363ed8c3\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"f97b666427af6476\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"c6e8c019c2cf6936\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"5c5c1c6aef01dea7\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"4fe58ec9cc68af97\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"6feb1815d554fe98\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"2b35513c24dda258\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"94012874de8775b7\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"2417ada2293695f6\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"2dcb21b7de1338b6\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"f6fbdbd0889a9b54\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"887f590f2d578ca4\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"51a07502233ca030\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"a655c5e0df14fdd8\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"5a51c03bf51c4544\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"e529a26764bdccb9\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"ebab2eedd88c6d20\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"931fbde562bd7859\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"611a7e84bb316b1a\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"cd64bfc30071c24c\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"ec021921868d3fe0\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"661ed3063bcdc4b4\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"6e6b9e3aefe1c0f5\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"d0c3ddf0fe23a9c4\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"9adc89c9ef8ee620\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"f2fc1bba3f839fd8\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"cdd4e9255e54b05c\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"f3554d3d9d57d009\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"f992960d85fec3cc\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"410822c5478521a9\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"1a03845f2f01ad4f\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"cf61c9c355727219\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"84d7b6263922325a\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"eb155d54fcaaefbf\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"594b1185108b096d\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"fd14c03cc89ecf54\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"44d391787fca9b40\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"c2e035062cf1a99b\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"063d03b0a8cda7f4\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"0f89253078ddfbc2\",\"/knowledge-medium/src/sync/transform.js\":\"317e76ffd545c23b\",\"/knowledge-medium/src/themeBootDefaults.js\":\"0d872d492b5b06ea\",\"/knowledge-medium/src/types.js\":\"839863ba1dc22ebb\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"13267027e5d92d9f\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"132729ef0ebb75d1\",\"/knowledge-medium/src/utils/array.js\":\"c910c58b3cf09c48\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"0fb7afabea716c90\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"fac35fb336eeba15\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"3166f5dc457b9530\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"196a14dbbc8b555d\",\"/knowledge-medium/src/utils/callbackSet.js\":\"e4c4f44669dbc683\",\"/knowledge-medium/src/utils/clientId.js\":\"b6683df6cc1a5ec0\",\"/knowledge-medium/src/utils/codemirror.js\":\"43b1e44e37ce1715\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"1a4200806ea1c7b7\",\"/knowledge-medium/src/utils/copy.js\":\"e60fd5ddd07deca7\",\"/knowledge-medium/src/utils/dailyPage.js\":\"b9a5217f0f33ef05\",\"/knowledge-medium/src/utils/dbForensics.js\":\"f9c36ac1761d834f\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"ec3a6a1ec2f84e8d\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"3354df55e90904b8\",\"/knowledge-medium/src/utils/dialogs.js\":\"f044826ebe234f8a\",\"/knowledge-medium/src/utils/dom.js\":\"117ee0aa3c3c1311\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"1c1b6372f1dc58fe\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"f17eeff3c8ffae70\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"8653bf107d35b9a3\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"30556a91bcff2d03\",\"/knowledge-medium/src/utils/flipSlide.js\":\"bbda0d0c8ca70504\",\"/knowledge-medium/src/utils/fnv1a.js\":\"19c93ade398049ac\",\"/knowledge-medium/src/utils/formatBytes.js\":\"7d199d2e1f48ce73\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"1e506624720ea254\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"c6ad418da0572881\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"ed0920443751f4b9\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"0e824bf7ab05d333\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"c31f84013e8c6b9a\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"05441cef38622625\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"ae01a8f20956d4d4\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"40c5b15f85825873\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"11a6dd7fbde9d0f8\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"033c00de7696ac85\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"e9272b3da71c6151\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"266910d2b9c61ec0\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"a6bb73dc36459446\",\"/knowledge-medium/src/utils/markdownParser.js\":\"8af29375eaf25be4\",\"/knowledge-medium/src/utils/memoize.js\":\"bd8994d3a81b7068\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"85602fdeaee86603\",\"/knowledge-medium/src/utils/nameList.js\":\"e134c4ef21394437\",\"/knowledge-medium/src/utils/navigation.js\":\"4d08155b05cc0a3c\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"03a40baab2632385\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"0ad82f5aa8aecd73\",\"/knowledge-medium/src/utils/panelClearance.js\":\"5a5ce1c46956e0b8\",\"/knowledge-medium/src/utils/panelHistory.js\":\"9e978080ded99464\",\"/knowledge-medium/src/utils/panelLanes.js\":\"56d0851195b5715e\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"298dcf7722f7b8b1\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"ea1ec7f47a80131f\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"264247153862a00c\",\"/knowledge-medium/src/utils/platform.js\":\"1aa79ec5811bc894\",\"/knowledge-medium/src/utils/pluralize.js\":\"af2eb204c54d9d93\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"da2de11d0a50a211\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"5219960d38a5bf0f\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"0a8841d6efe0e0a7\",\"/knowledge-medium/src/utils/react.js\":\"f34fea180d5cec8f\",\"/knowledge-medium/src/utils/relativeDate.js\":\"fcd39f912d946d9b\",\"/knowledge-medium/src/utils/relativeTime.js\":\"4da4440a7f3ec68d\",\"/knowledge-medium/src/utils/renderScope.js\":\"938e7d3cbc3dd830\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"448b990ff7063502\",\"/knowledge-medium/src/utils/routing.js\":\"517f8017c06f1547\",\"/knowledge-medium/src/utils/safeMode.js\":\"0df53eebdbd8322b\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"4345ff29870668e0\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"52f60665f04385d0\",\"/knowledge-medium/src/utils/selection.js\":\"9bd1a709e52e7ad1\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"bd5e955926fc0910\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"993d9b9b3e10120a\",\"/knowledge-medium/src/utils/state.js\":\"123ac3cbddc59b3a\",\"/knowledge-medium/src/utils/string.js\":\"3546387fc854e4c8\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"3afe008e8a9e6bbd\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"4aaca585f90381ea\",\"/knowledge-medium/src/utils/toast.js\":\"0e37cc912f2767c3\",\"/knowledge-medium/src/utils/toggleStore.js\":\"1782011e7ecc337e\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"a9334be35a5fdf6a\",\"/knowledge-medium/src/utils/userActivity.js\":\"ea30cb34eb58674d\",\"/knowledge-medium/src/utils/viewTransition.js\":\"ce401169ed820bb4\",\"/knowledge-medium/src/utils/viewport.js\":\"ec7e1421f764519c\",\"/knowledge-medium/src/utils/webLock.js\":\"b3fad9873e96893c\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"779441b1ef1c06f8\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"8c7747ab5f7db470\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"2fc65c94f3d59983\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"eb63758abf427f28\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"3e085bfc8937cda4\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"68bf70447a730034\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"7b1ee8cba2097299\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"53b0454c83db20f6\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"4336bafb9cbb7c87\",\"/knowledge-medium/src/vendor/react-dom.js\":\"c35602f973399b4e\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"38b7dfeca52ecaaa\",\"/knowledge-medium/src/vendor/react.js\":\"41d0b0d740e7c9c5\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

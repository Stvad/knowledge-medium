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
		buildId: "8754a7405c9f-7cae5f44",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"17097f0c863f883f\",\"/knowledge-medium/index.html\":\"17097f0c863f883f\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-CGFmeSMn.js\":\"8a6b6b479afcf03b\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"71d1750b93bbf715\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CWSnYvME.js\":\"b5693dfcde783e84\",\"/knowledge-medium/chunks/FacadeVFS-CX2Ahl8K.js\":\"45843a00ca90b430\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DMLz9uDR.js\":\"1879bbf51319dfa1\",\"/knowledge-medium/chunks/MemoryVFS-DUn2Q5Jf.js\":\"907c0e6061817054\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-JnPw2tWR.js\":\"d90f2179a72ddb4e\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BHclU_8Z.js\":\"89582a68d3e99e83\",\"/knowledge-medium/chunks/Preview-CmCl9C91.js\":\"c2789572821325a9\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-Duro25xf.js\":\"7f11e2c35cb10402\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-hhb2f9o4.js\":\"a38be680d62fdf69\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-b83sy5J-.js\":\"d21b87e51e329261\",\"/knowledge-medium/chunks/freezeExtensionImports-BB_uzUBa.js\":\"867959b7eb1886be\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-B1frsKUa.js\":\"2e9b12d977b272ff\",\"/knowledge-medium/chunks/react-BcJN9aEm.js\":\"f54bc10521ed85f8\",\"/knowledge-medium/chunks/react-BtP4-m2R.js\":\"0ecf81dc6e9a182a\",\"/knowledge-medium/chunks/react-CDtzqW4g.js\":\"6a28117bcb7ebdb8\",\"/knowledge-medium/chunks/react-CujaOGcB.js\":\"7ddd28a1341dd2b2\",\"/knowledge-medium/chunks/react-Cv3Zc0Xv.js\":\"662fc3bc9212cc05\",\"/knowledge-medium/chunks/react-DkjL0oHw.js\":\"4e6cf25c3c244320\",\"/knowledge-medium/chunks/react-DqR2Cg2x.js\":\"e20a08f487e3ddf6\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-D5I6zXLI.js\":\"4df4aff4da98621b\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BSjf-wU4.js\":\"1f4aace18561572b\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CyC6q4Gp.js\":\"1c16c3f9bb0b4b0f\",\"/knowledge-medium/chunks/server.browser-CYH3W3jJ.js\":\"763a3c4833726609\",\"/knowledge-medium/chunks/textarea-DuZYOrsm.js\":\"d36171479b01a343\",\"/knowledge-medium/chunks/ui-whpyybsq.js\":\"30dda19465eff78c\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"5ce46608129631ad\",\"/knowledge-medium/src/appUpdate.js\":\"6ecfc676041c096d\",\"/knowledge-medium/src/appVersion.js\":\"cbfe707cf376d6b9\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"4ff7891b85249eb6\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"d55b451405f2a7ca\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"43808b63ad01b804\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"dc88c22551436c57\",\"/knowledge-medium/src/components/BlockComponent.js\":\"26d57fee41c77056\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"c280eb1f7d402499\",\"/knowledge-medium/src/components/BlockEditor.js\":\"bddfce0a3b94d768\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"004a05af588bfbce\",\"/knowledge-medium/src/components/BlockProperties.js\":\"270b035a371838ad\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"acff8a9496bb01b8\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"076af15b517e0a84\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"284317301943bc2f\",\"/knowledge-medium/src/components/DividerHandle.js\":\"5c606c67f7ed8b98\",\"/knowledge-medium/src/components/DraftEditor.js\":\"feb287953949bf4a\",\"/knowledge-medium/src/components/GutterPill.js\":\"f192ef716f2ea586\",\"/knowledge-medium/src/components/Header.js\":\"3f968bfb52ee92a6\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"c5cda4a49ab51fc9\",\"/knowledge-medium/src/components/Login.js\":\"f3b4dcf6e1451f86\",\"/knowledge-medium/src/components/SourceReview.js\":\"39cf2b6ab5625104\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"b9001629b4a2a5bb\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"01ac0796a2802a01\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"7cb847f9b82c765b\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"5675b62ba0f10942\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d843de012623f4d1\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"f960a8bcb087f703\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"c821ad6151f1c2d9\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"ce57070dd3487e5f\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"f34396c66946f90b\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"f044a65ea0906a28\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"96ed624cf4989805\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"e0bbd45f0120fd12\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"e62f06744d40323d\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"eec85a1180e504e3\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"3d7fd08f2d4c441b\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"34c9c3e8612959f0\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"d45134c5d211b0d5\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"e457c57521d83529\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"b293289974a10d67\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"6ebbc315b7cf9810\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"6209f78d83ad7fee\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"8ad6fe11e905bd10\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"30674482e65c9db4\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"56084b86e65161f2\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"47574777ab75d83f\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"dc10dde955dd7ea7\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"17b2c617a8ef39b2\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"c26b5ee865d344de\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"862311bf31b731e3\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"7e47733f90595845\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"c9df2a97ec8fc66c\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"217d6e5c7eb6ea2c\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"b39f05bb2102e03e\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"ce4d86d89440eb09\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"df59854cce5d7ed6\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"604b42ad6f751411\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"491dc8f070e762dc\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"b46cd0e146bba35e\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"b186a146519ffd45\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"e1e26f8137d4e1e7\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"65750c5df7c816e9\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"cc02f38f98b256ed\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"33f3f005a725240c\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"996a113a8416ea1e\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"0e8b6a43b991fac2\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"82f769f26a3cfe48\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"2cd9efb6226f1c29\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"5cc8634390b2b5df\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"7ac7348ba4ae6055\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"ea84f219aa99515b\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"f6f85c15e5aa3555\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"c1a9abaa4b58b7bf\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"d4d33ca3ed98a783\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"0dc239613920f01b\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"754fe3b9ee9565c8\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"d2ccd4d669b2a6f5\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"9f99f6840045fdd3\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"062f109866a8da5e\",\"/knowledge-medium/src/components/ui/button.js\":\"160aa009d7abe1e2\",\"/knowledge-medium/src/components/ui/card.js\":\"b9747d5a083dee4b\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"a6945cf86a1eb29d\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"8bd9f2e623148685\",\"/knowledge-medium/src/components/ui/command.js\":\"06b60060c1b9cec2\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"4dfd06eac8a95ae5\",\"/knowledge-medium/src/components/ui/dialog.js\":\"311eac9ced71e361\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"a7690d6e66b98bf6\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"efde251015f986b9\",\"/knowledge-medium/src/components/ui/index.js\":\"24260eef52c218f1\",\"/knowledge-medium/src/components/ui/input.js\":\"911ea4bebc2c010d\",\"/knowledge-medium/src/components/ui/kbd.js\":\"8275516078736736\",\"/knowledge-medium/src/components/ui/label.js\":\"2ebcb3b5cea42742\",\"/knowledge-medium/src/components/ui/textarea.js\":\"dce4892c9c582753\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"f0a6cc3b0c49e289\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"649945aec4922f89\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"59aa966e8277721f\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"4f54b764fbd5eb27\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"6188c224a62a9910\",\"/knowledge-medium/src/components/util/error.js\":\"d01ca7c6aeea12b3\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"14d63886739c0f0b\",\"/knowledge-medium/src/components/util/suspense.js\":\"e0ead19359e72523\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"1d582c03b43b719d\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"0bb8b0d12ea25997\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"b6e684638af17c4d\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"9d52b24b556b99a0\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"410d478bc77c266f\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"1e419be300a8269e\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"52cba6ec525c49c1\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"ec6961f70b679f77\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"abf2ed29df1eba7d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"73f69f13aeb07632\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"bad703f770ee428a\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"48ce0c83cb5557a4\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"38a1d6f65abc3cfd\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"1ae7f7ef56b86bf7\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"3dc04d729c2ef244\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"a040cfde7cf2b6f7\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"98451e90c5fe9dd1\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"699454fd9bf253af\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"3b45fae3f9c896ef\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"ef850a573cf5f582\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"18375e0d3f79df20\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"852e175d7202a2b5\",\"/knowledge-medium/src/context/block.js\":\"fd7b534e44dfb821\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"36f1cb0f3b7a6918\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"59363ff2b49616d9\",\"/knowledge-medium/src/context/repo.js\":\"b7bba0fa0642c227\",\"/knowledge-medium/src/data/aliasClaim.js\":\"cf8573debe0fc72f\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"ec16956ddb46bd79\",\"/knowledge-medium/src/data/api/blockData.js\":\"89b88318ebce9123\",\"/knowledge-medium/src/data/api/blockType.js\":\"5097657f639505a9\",\"/knowledge-medium/src/data/api/changeScope.js\":\"441f386543a6db71\",\"/knowledge-medium/src/data/api/codecs.js\":\"867fe62e7cab2cd3\",\"/knowledge-medium/src/data/api/derivedData.js\":\"2f3c13d257b5f98a\",\"/knowledge-medium/src/data/api/errors.js\":\"d61403a106367bef\",\"/knowledge-medium/src/data/api/events.js\":\"e61fcdbb4c1fdffb\",\"/knowledge-medium/src/data/api/handle.js\":\"8d3d1e0e20a4d5ea\",\"/knowledge-medium/src/data/api/index.js\":\"ea2503a8a1fba826\",\"/knowledge-medium/src/data/api/mutator.js\":\"450f41b5ef9135a1\",\"/knowledge-medium/src/data/api/processor.js\":\"0c7840472f518801\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"af8e2472d4c16449\",\"/knowledge-medium/src/data/api/query.js\":\"c9e5140cb7bf8e7a\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"a0cb95827e2d0a95\",\"/knowledge-medium/src/data/api/schema.js\":\"8d3d1e0e20a4d5ea\",\"/knowledge-medium/src/data/api/tx.js\":\"8d3d1e0e20a4d5ea\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"6dc173845c730a2b\",\"/knowledge-medium/src/data/api/user.js\":\"c2be7336296bccc7\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"b2201a2a4a9f6777\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"d3883fd146b0e2ec\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"454d6d40e14459b9\",\"/knowledge-medium/src/data/block.js\":\"ecb96c16ef6c7200\",\"/knowledge-medium/src/data/blockCache.js\":\"f2e0d38c18aae6f3\",\"/knowledge-medium/src/data/blockId.js\":\"694fcac4f5ab2f7a\",\"/knowledge-medium/src/data/blockLiveness.js\":\"7e9841be499eeced\",\"/knowledge-medium/src/data/blockMerge.js\":\"9b7455a942ae479b\",\"/knowledge-medium/src/data/blockSchema.js\":\"e7f10b68dee08624\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"78dd571a9746445b\",\"/knowledge-medium/src/data/blockTypes.js\":\"7b3cad342e5522ae\",\"/knowledge-medium/src/data/childrenView.js\":\"424a50d1a17b79ea\",\"/knowledge-medium/src/data/clientContext.js\":\"3961f0ac02eab31f\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"6b29a06b0939c895\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"89fb7ef0b7d3c5fa\",\"/knowledge-medium/src/data/derivedIds.js\":\"3da692d74dd3e045\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"da00e61643913fe4\",\"/knowledge-medium/src/data/facetBridge.js\":\"a1358f45c7481365\",\"/knowledge-medium/src/data/facets.js\":\"9f0a5636c2fea2ae\",\"/knowledge-medium/src/data/globalState.js\":\"370ddc38dbfe18d5\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"c33d665b4772b43b\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"b0b832b580e82d7c\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"8031923c58f79f28\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"8176dc85cf9be8fa\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"3e1751e8ff39d955\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"d97b7e6c3dc4d2bb\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"d304b1f5e0a57b91\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"ede89d46cfd23cfe\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"4af9aaeb7f6241c0\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"0b4c2bdf99ce09a6\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"611e3c9abeb7cace\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"f5ac0b531dfe7617\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"08073507df694a3c\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"514dd8a83661aa2b\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"dee55845112ebfe1\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"c111e19f334e3313\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"e5c2eb4c90f9a58d\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"96774172931fe380\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"eb6f5b1ee1aaa944\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"0b30075120c49b6c\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"ac7052dbf0c3f8ab\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"4a2127021de61e6f\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"107a16ce5e09586a\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"c59b780b1bed14ca\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"7c3d2e6f23f9d61a\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"1ee80ff405a5c87b\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"85134a5ae1a564fd\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"c3fffac71ac201ce\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"e954c3977a937a26\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"79333bad5c879cfa\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"dbfb031fd8baca40\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"6b61a9c26a5db7c7\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"5a3f205f6c0d6938\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"4b988e668728638c\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"5e2aaec1a03738c4\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"415f8bd290c6707a\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"c25541ca5cb9b6a5\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"0fc7978f78e186fa\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"6736e83c53a57cff\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"4b079e622112d6bb\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"c2610b1e7a63d0b6\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"08643a46d0e9fe2f\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"47ea9f7d1f617a84\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"120f5b632bf6d484\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"56dc7b73a93f7857\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"5745c535febb3e5b\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"e2781cc9b4eaa8db\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"66a091e6867b8f5e\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"f84a2a2ed036c0ba\",\"/knowledge-medium/src/data/invalidation.js\":\"37c8ce9f6c58006f\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"f4afa05e2e9fcfcd\",\"/knowledge-medium/src/data/kernelPage.js\":\"17b1d74526135927\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"fc7d9381221bc6ac\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"8fff1bde7bf877a0\",\"/knowledge-medium/src/data/localDbStorage.js\":\"df6ac6338e941150\",\"/knowledge-medium/src/data/localDbVfs.js\":\"fb10bae6a1ac150a\",\"/knowledge-medium/src/data/localSchema.js\":\"ad5c92dcf4f1dd8e\",\"/knowledge-medium/src/data/maintenance.js\":\"28992728bae7077e\",\"/knowledge-medium/src/data/mergeProperties.js\":\"3d94ac4171e589e8\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"8ab76368d1bf3202\",\"/knowledge-medium/src/data/migrationsPage.js\":\"d988e6a794cbed5c\",\"/knowledge-medium/src/data/mutators.js\":\"12a148c0c87a4f80\",\"/knowledge-medium/src/data/orderKey.js\":\"16630c73c45680f3\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"d385cab3ab6478d6\",\"/knowledge-medium/src/data/outlineSurface.js\":\"cb10864dc6795b6e\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"bb46f7f2219b8ad4\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"14413cb4e21f435a\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"3d29a49b4fcdc413\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"e7b6265f9b38fa04\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"f7ea4dc96128d277\",\"/knowledge-medium/src/data/properties.js\":\"ae6c7a776c568d18\",\"/knowledge-medium/src/data/propertiesPage.js\":\"e1fc6db7934f906b\",\"/knowledge-medium/src/data/propertyChildren.js\":\"69d70b2016e129b0\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"de8ea03d5edf2119\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"c69cfa855c223de7\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"1febde3235de8262\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"d10738db7bc4b3cb\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"a62d18ff0d6ac545\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"e2de8ab7d333e865\",\"/knowledge-medium/src/data/propertySeeds.js\":\"a065f9919ecac8cd\",\"/knowledge-medium/src/data/recentsPage.js\":\"225f6375090d5162\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"214df6644b49cb0a\",\"/knowledge-medium/src/data/referenceBlock.js\":\"dd54bb8e3c731cce\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"be4850a6ffb62527\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"d194435ff530be62\",\"/knowledge-medium/src/data/repo.js\":\"7824be66b88e92bd\",\"/knowledge-medium/src/data/repoProvider.js\":\"59c1f70d7bc807d3\",\"/knowledge-medium/src/data/rowProperty.js\":\"b98499aad0936f6a\",\"/knowledge-medium/src/data/searchFilter.js\":\"f43a997c98c3442b\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"295ecf9273c34c3e\",\"/knowledge-medium/src/data/stateBlocks.js\":\"01ea1a0fe3c943c9\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"c6f50914bc353a42\",\"/knowledge-medium/src/data/structuralInsert.js\":\"bd020ed8c379c7cf\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"02d69b3f2267f777\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"7d172627d23f7bf8\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"61ce1fac92dec3b6\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"e2104d44c51fe1af\",\"/knowledge-medium/src/data/targets.js\":\"c978dab62f7bb7bb\",\"/knowledge-medium/src/data/typeColors.js\":\"df82bb1ba2e50cdf\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"c5acae8be393cb56\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"bda38434a2f4ccbc\",\"/knowledge-medium/src/data/typeExtraction.js\":\"543a5e120947ff00\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"d05a29f865af8595\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"c874cd4020af2f76\",\"/knowledge-medium/src/data/typeSeeds.js\":\"448d082026899533\",\"/knowledge-medium/src/data/typeTagger.js\":\"e27e4376812dfe67\",\"/knowledge-medium/src/data/typedRecords.js\":\"fbb42d50e7151513\",\"/knowledge-medium/src/data/typesPage.js\":\"f2894423b09751c2\",\"/knowledge-medium/src/data/userPrefs.js\":\"8b68bf47abb13182\",\"/knowledge-medium/src/data/userSchemasService.js\":\"09ffb447050cd496\",\"/knowledge-medium/src/data/userTypesService.js\":\"39d9532a8a734038\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"b834baa7f024eccd\",\"/knowledge-medium/src/data/visibleChildren.js\":\"9ff9585f48e376e5\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"cc181115f0a7be2e\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"4312dc9f0fc1203a\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"41d27d72681674f1\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"21d8f571493fd278\",\"/knowledge-medium/src/data/workspaces.js\":\"20206b17ccd71c83\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"b4a57ec7a1260b47\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"504ee4da348fd144\",\"/knowledge-medium/src/editor/atTrigger.js\":\"6f7d518e8125e3ca\",\"/knowledge-medium/src/editor/autocomplete.js\":\"8feb911b67c02ef8\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"e582a4f3992e3389\",\"/knowledge-medium/src/editor/contentFlush.js\":\"a60fada6d64c04cc\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"5c25e0d6a3181b73\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"4846ec5658524575\",\"/knowledge-medium/src/editor/insertImage.js\":\"10f73de2be3008dc\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"a08765f0af95644b\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"723634b2b8e75671\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"922d13c67ebe4d48\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"00316d5798cefe71\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"1d5cad4af94b18dc\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"515810126fa2cd37\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"3d6bc8e47025a30c\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"a590130baa55f339\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"347a0ef31a27be5e\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"f8320dfc9022b129\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"53bd0865b2e603f7\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"ca54221482d65bd0\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"f57d020840b80ce4\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"cede545e648dd081\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"ff7ed3437de2d06b\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"e09d16de155a5e95\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"9bd1b7cd63dd6bd4\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"43c7710a18f2a36d\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"dd4627345331903e\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"82f40cc9103227cf\",\"/knowledge-medium/src/extensions/core.js\":\"ad5edf54176346ad\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"f9eb4b29ea64512a\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"041bc6f7862167ee\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"b6ec27e1fba986f1\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"a226938bd960b1ba\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"b8c071daaa2f471b\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"42423abac1c8722e\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"65b0e27f865252f6\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"2c3eca8faddf955f\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"61efb5198bf221b7\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"82644794305bffc1\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"bb38208f6efa2687\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"3f284f5f1af34fa1\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"5db0eb8dc1cce816\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"f3cee79543aa5220\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"58f0ccc3e279de6a\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"a9082552c980da8f\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"3ef8a564d9fe3259\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"52eb1fc2a75127e0\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"f6f9c3a65023be79\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"d6c66027a2ea13d9\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"c4e60b1651c5b791\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"8618af35f0db27c7\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"3f0d11aaf75dea1f\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"c703852f05b45644\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"498f390c228fc60e\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"a63e82a8c5c98e18\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"c961b3f4986ab7bf\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"4869abca8f3e2ea9\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"61f5598305fdfb3e\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"65d4caa33d9da956\",\"/knowledge-medium/src/facets/facet.js\":\"66556e9357efbe90\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"2168f989eb458595\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"09c43de7a4fd44c1\",\"/knowledge-medium/src/facets/togglable.js\":\"a3d1c157954bffcd\",\"/knowledge-medium/src/facets/variantFacet.js\":\"4c423c4f93b2cdd8\",\"/knowledge-medium/src/facets/verbFacet.js\":\"890923f7090c32aa\",\"/knowledge-medium/src/hooks/block.js\":\"2ecaf2e168e93eac\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"973a8be913bbafca\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"fd5849831c6eb6ba\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"f0e36bed61c0ebb4\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"6c25adc036e33c9b\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"9f378615e2b4a48a\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"ded68e34a217aff1\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"9bfa5eb4a528c02b\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"d743374f87d23f55\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"d094d276f98e5ba7\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"c072f098d606166e\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"88a09b9a4ff154cd\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"81bd99d6de1558d3\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"775d3d0ed6ba2b6f\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"b09e8d9bdd1e1ddf\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"6d50689dee0e90df\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"34b897cd20db601e\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"85d480ed20377468\",\"/knowledge-medium/src/lib/utils.js\":\"812b6eafeff297c1\",\"/knowledge-medium/src/main.js\":\"5aadd3cd1a23915e\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"358a6c8ddab1131f\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"6be6b49b88dfd74e\",\"/knowledge-medium/src/markdown/context.js\":\"21ddfd0226438abf\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"cccfc461a5ae5499\",\"/knowledge-medium/src/markdown/extensions.js\":\"1f1117eb95afa94c\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"7e4225b68c47e9b3\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"edc30374d9d5d91a\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"81f8a87981633817\",\"/knowledge-medium/src/minimal-editor.js\":\"9521c269d9397d39\",\"/knowledge-medium/src/paste/armedCut.js\":\"7134958110060235\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"26e937ba57790adf\",\"/knowledge-medium/src/paste/clipboard.js\":\"39bdbeb49340e3c6\",\"/knowledge-medium/src/paste/decision.js\":\"68dc2f05e38bb374\",\"/knowledge-medium/src/paste/operations.js\":\"679360503b821630\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"0fb680c7105d0946\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"434f107131587447\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a75cbe82b23d53ba\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"e52274c8868d7554\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"d56451c7e5b0bff9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"c0a39c8a5df87608\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"4f09b127183807d9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"cc53b0fc40bf2635\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"7ac543d950ba3c47\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"cd9fadcdb05e0215\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"6447fe74b5df6706\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"c8574c8ada951fc2\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"ce20e277dba350e9\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"ab72b32f7376f743\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"435eacd9632b5803\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"5a210cb93c7da078\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"7b3853c152d89695\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"5e5ca0eadeebedde\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"db96ecd9ff47bc07\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"bbe2dead193863dd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"2a72a712259a2329\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"ead53ed52107c0cb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"53c70e398d86374f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"6682770a5863ff7a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"4d837febbbb0d663\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"b818cb93ab1f7fe0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"c96bf1b9d7398673\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"0d5293e3a0c5843c\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"e426798be9973806\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"4e6ee5a1813569da\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"06e504e80abb2910\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"218b418449047810\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"0550df7c6c5fb6f2\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"228401a044446892\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"2979f0f5d0a46202\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"835340b4e0d69e0e\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"e3fcb75197ddb607\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"1066883061029a91\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"46799ffd2328635a\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"9749e3fc7f62a3cf\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"b67e99d3c888f32d\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"bfdcdde2beaf2669\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"d4665759b16a9e9f\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"a03f733f2b2e71ea\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"881ed9faaae57e45\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"4bb8ae689a73a184\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"992347162b2b1e89\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"56cabf901feb3a13\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"873275f7875225f8\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"27ce4181f8df103c\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"9e30852e88d1701c\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"829ed8860519d458\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"469df5fc3de3731f\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"1b9df64f13d4c03a\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"ea7e837daf2c6ec7\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"57935633d6e320f6\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"bb6d6f5fe1fd46cc\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"637c08c7d63d2db7\",\"/knowledge-medium/src/plugins/alias/index.js\":\"c448d6f90504d46c\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"b2ffcdac1a048b4e\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"86142d99939494a2\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"b0a7b602443f4b88\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"c80ae1c98b17ca4f\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"6c1caab230f0fc39\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"3f578e6ae704f51d\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"98a6540fb2e127e5\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"77b0484b12187259\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"1a7b08348170571f\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"e1ce458f9e060aaa\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"d6623044528e0cd4\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"4eae2f588ba10fa5\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"d4c0cb4157cc3c4b\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"80f8d48612bfac49\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"7f69719bbae7e142\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"a69fb0d22648511d\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"fa3e06a11b645fba\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"1f0245e178762126\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"bb3c5e1cac0a9f87\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"bd4ae5657faa4236\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"1d36149b43d79a35\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"8d6fea78a584796a\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"7816e65046705866\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"e3b402ad1eaa550f\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"77ae189d6b8f0174\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"ed4e3ad572ef88cc\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"47a4c12ea68af998\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"7cf5eb179fb4d82d\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"340bf33b82d96a01\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"be66299287745544\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"c6389a7c57c62d43\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"5842820bae453eaf\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"180cd33b06ff142f\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"368825952ba2144a\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"1386ffe7b069b291\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"b687bdc25d56dd4f\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"398dc66d2d96ec2e\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"1db56d65557f4b10\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"3d0628dea243d792\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"4e81f4cbdca0ebc5\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"c4ad8a664251de33\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"83153b13644c5261\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"902933ba33e636f1\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"7cc6fbee8325e888\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"9167937e90a89fc5\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"0c8b6560e8e50166\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"c374aa528dc3e479\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"7bc4b28c307aad7e\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"251b1c0ce95c70b4\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"6ececfff26d4093b\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"acde6427aafc12fc\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"6843654d4497ce5f\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"4439b47590999217\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"501cc2a7375e668d\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"83c9d5481a66a440\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"058d1204dd7e50f7\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"04af1c1319995243\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"c296367115e2d732\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"580a9ec283c97765\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"b3a5f9e7ed18d7bd\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"75af7543af2db956\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"ad8938cad241b895\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"57ec4338bb3a997d\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"964f89c2d3169d6f\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"06df15fd044e4575\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"22ec5f595de56c44\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"c90b5168f2aa5d92\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"828e7ad0b663f95c\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"185362f7b5e3ee6d\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"df4389c0cccd5317\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"414f6a3b388c03d5\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"e50a86136bb10f73\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"1f4dc87425de3984\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"c7defd3687d5296c\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"226b2e31b60c1d1b\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"3b0c9928455f1907\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"3af5c9cb6705992b\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"d99559631251ac38\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"859b93673639eb48\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"933445d5bb0267c0\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"d4f06a3f576e2202\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"70733a1a136d5b73\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"ddd39495bc143fe2\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"80881dd06e82bb04\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"8aa6aae61e48d20d\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"bf6ce850105bfc37\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"0588323dd6b55182\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"3031a75fbf338493\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"149360091a8964c3\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"b0e3356c39a9d22c\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"7676a11409ba0102\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"c6d3b9cce3cc0ed1\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"712c47b0fbdd3867\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"6313a39007f24e9b\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"c9201cba0358299e\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"ae20babb259dff52\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"7eb4034c896c1dc8\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"d6d2f7d7bd02a6a8\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"a31dbcda8d7ac137\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"d7f3fa64794f73b6\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"f85266548317c862\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"ab0149376bf7fdd0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"52ba0d8407085f17\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"b1a00bd7e2668a9d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"1c5fd1c6447cddc7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"740f0f596814e447\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"34df690726b01d4f\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"826db8e7aa1eff47\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"b1983ae0e9cc03a5\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"4902ab8e91e5c494\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"1ac2fc1ca5658a1b\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"8ab2a9933cf2b6a1\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"5b2f699af18a9b1d\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"7f1bad5740c1accb\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"ad40c20a9460a4d1\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"ca9fc5b910ffaab4\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"d8200e20204b7973\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"68c12e8ec80b195a\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"732ba9bebf95bed5\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"a77f1ab6b463f98e\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"6a5c69a21545fe8c\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"7b21e09f48c4c32c\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"fc0003a6d3be724f\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"8bc76ba565b6ff52\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"ac9e84f2ca62bd36\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"a577f75f6b1a591c\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"2902a70f1f323141\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"67bc321287385bd8\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"5d4ff32c0fa5e400\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"29ac31ed7b574a1b\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"fc466f9a8a913134\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"13e23ff7970b3eae\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"b61e933233973297\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"60db01a33eedc713\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"21c8588d04651692\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"46583cbe39412768\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"71b3fa3d94df9f59\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"038645849513f911\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"60507d2117245fe6\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"511479e59d4fbd81\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"24c7cb67b5a84a2a\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"b06e3d41e033cafc\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"e9d53bb249ad4abd\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"6f3dc0990f1eec01\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"94422b2dc953c22f\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"914787202c6b0ab3\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"27a9ad6d48f5879d\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"6e65bc3a42d58cfb\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"2ca94afe91eaefce\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"425162e74ccee57e\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"a51e8dbdd70089bc\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"d35c61bfa352c95c\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"63519944c7cc50b7\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"011c0564a993fa01\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"4f70a8411fb0ff42\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"8707c3e272a34123\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"32c5052c4ae8de35\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"32c1f83100d2a90a\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"6ffe2d2287c730ba\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"0238dee30da40aee\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"a1c7efd6d57eed99\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"8562932408356bb2\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"bf66b2cd26985b74\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"1a7a576b12d04cc7\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"2c873174b41dc89d\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"0c782b4823f44f42\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"06c86255f5680788\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"23176bb932013b78\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"d01a956feb242f4f\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"6278d3562c83ffd7\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"cde1c40de078dbcd\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"06929af5c9070278\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"31034dc37a69e959\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"d9cd83b91b5102ad\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"81d5190e901f357b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"e48356a120b35ff9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"0149524a4f5590e9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"003875c8a7889c3a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"bd764c28c898ee39\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"6f4d0415d6b60ed8\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"18e246e981c42069\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"e80477a94966b417\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"10a2a15f1a0000bd\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"7e0eeefb3545a75e\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"0fc110303f423e02\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"b1a29edf250ffc54\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"2f229336a031aaa4\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"5587d2e40a29d3cc\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"f9ce80c0bc32a018\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"c05a88457f6d8d54\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"c42cb95738737b81\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"3165586725f92d27\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"ae51355bab58b493\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"d8a00e58367d6fdd\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"8bbebf099d6c0644\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"ed134a2c58b29862\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"ef0b778352a438fc\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"94f8c554d22395ea\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ef9d8495466c7a7b\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"8c6aafbf65cddc32\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"f34e366dd47b78dd\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"c47e11f3656b85e0\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"eeee3d03c55bf8bb\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"bdd700b4034aa3a3\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"a1973365472e99f3\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"8e3194ba5aa65f3c\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"873caa628f7bd9c7\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"b8d8622ba570578a\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"a71213992fb3b789\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"3a3e0ac032be7707\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"669201fa7a40e506\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"bae438545576fa0e\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"56cf868a1af5abbd\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"daac4dc15e13e27f\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"4ed75aa41a2974c2\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"a90e798cd34eaac8\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"9654af8acb34fdf9\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"20af1099c5b1444e\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"78b7a9323f82ff65\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"8eb3811b05e650b7\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3e872fd368b57e21\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"ef88c9190cdfeb9b\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"cf77455d66c05216\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"c59ca76e02252378\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"61da856976b337e4\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"b819b37feb42ba18\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"8f6380502b9f2e35\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"3d0003b1e3b484a9\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"9d8a23e5f14ecebb\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"3bd00ea608ec9963\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"d3ff255d54bf6eab\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"ca5c800aac3f1df3\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"354d685243da78c1\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"2f1314af697ba6b3\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"d0f004d230039d76\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"607a7cc83a30b7f1\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"88df8d9126893e38\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"b0801de6e254af8d\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"1fdd5520f3557125\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"7cc72db050d45b24\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"e1913b7a57639d96\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"94ff1cbef2bc6e93\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"8aa768a7648c83ce\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"a122e7498a70d52f\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"88c567ecdf7f88ff\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"31199b5d7dd35e91\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"f3ef1ddc9ed6703d\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"7fb6a3b9ac616426\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"7c18db12420365c9\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"ac48f5506d02641c\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"ff13ee05f2836604\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"1d256ef0e92b2b00\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"153e3374b8bcbdc5\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"e495a98622bd7b4c\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"0a1e65ec727d3b61\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"982a9538aadfd2b1\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"f89d0f9b39ca8963\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"5e0c14066533578e\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"d32640597821e63c\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"829e3eae2432fb1f\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"6691dbf0884ed3e7\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"665054c8af06557e\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"36832ea9df43988b\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"b7eb8733594fe3ea\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"10e11115bd0f41b1\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"34c9d5a30cb178ad\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"e7c15e4e1a403646\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"7680203b214d5b07\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"ec7a4c93ab3c35f8\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"c834fee9b779848d\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"82276e94539cb293\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"b8d5bd2fb1f34294\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"c288be1acd9f9119\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"6cc9cc8b346ab2be\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"2892ddeb7e56899d\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"c4797f0516be1332\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"f602f7d6f8450c9e\",\"/knowledge-medium/src/plugins/geo/index.js\":\"26d1d083614322eb\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"13a884bc99c6c3b2\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"708d666ce1a9b132\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"425807bc463886ca\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"152802c61e7de1ff\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"c3b32e639a3f6b0d\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"93d6f7d8faf50b5b\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"39973142909e4c84\",\"/knowledge-medium/src/plugins/geo/query.js\":\"897e47282f5ed291\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"366f0f09a9caf8cf\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"dbf9639350d726bd\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"a7912095fe528e2a\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"346c4efa325b77d6\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"9ac2ec8ca932eb25\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"73d15933234b53b0\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"7aed8bcfbe8c6995\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"9cf70ea48df5ed56\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"502f0eefb88b1220\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e2cf981c410af39d\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"b44dc93c49159a90\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"8e932ef7d7a6eb0a\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"43a8cae9bfb50e38\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8f54764f39712a37\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"7cdbfeb5b94d361d\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"844f0232c490e74f\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"9be0b1a81374c2e9\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"640a606c78c7669d\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"96ddf6366f964b94\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"5651a925af48540c\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"a44e4f231263a30a\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"c72e6b3c36ca1533\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"bb9de520d60f0814\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"129970bc1cbf9489\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"c0aed8e52684bb02\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"c2c1f60f873ab0d3\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"ba5a550206adb485\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"8ed20dd3880c09b3\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"be59b11799792189\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"94e4ec7133a0d7a2\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"58d6d444b17133af\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"3e6b7ab18fa68adf\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"aba41fb5c5887eea\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"c3c8dfcba7e338ce\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"cded7864897a1a80\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"4d97cb66edb0ee4e\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"27001ae1ebf953ad\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"603f4162f05672bf\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"9a8abc961a1506b4\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"7980d81edeb926d5\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"1945485e92baddb1\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"4e6f6c0fee2b5185\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"853d54c9e8bcd705\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"3e62d67895aa7fb9\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"88e2f5e0c8ac29d7\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"98ea776ac8e41673\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"b5cb6809520d8145\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"da826d17fd0d9e43\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"e68b2daad6dd8261\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"114f6de00ea294d1\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"679e3493c3fd7a14\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"e114fb2cefaa4d2c\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"27290d58159fa66f\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"5b444b376a3e805b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"3ce07aa4ed5771bf\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"3f366185cec6bb07\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"ce36cca2378ce22c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"88f5731e205f5335\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"496f48ba334eb148\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"2a54052eea342d10\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"739f55f9737d8088\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"34247218b3d2260e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"253cb5255a71d6fc\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"bfe36e9538fb8f47\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"fec494c8073d703a\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"24de52ef95d38cfd\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"a3ca9dd1180103b7\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"f3f9002ce3e64eb2\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"0923f74b698f95fe\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"32d3c969ca590fa0\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"3405888ee5c40a41\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"75f053ffde6f757c\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"0dec0b0fbdc29d71\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"9fa1a07b74d43714\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"7c1be1e393308b2d\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"f1a06e45dfc930cb\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"e493668805e6e46f\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"ece60f064903ad8d\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"7ae344036c6e171e\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"a9fd54a2e8f80722\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"ce9597bc5c1a62c0\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"536c350415b6cd25\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"f9b79434e59ab43c\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"c8457d1775d27eb0\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"06f5cf7efb33ee29\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"97600ff8920f0c39\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"bd16ad78d7f06f0b\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"ef238c3e66382636\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"9fb8daa50626533c\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"24a5ae590738bd03\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"fa888ddc7e00c1ca\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"a1ec46b634f25d61\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"e8be963aed5116b1\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"b0ba64a2791e5594\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"f80c9537f5288ed8\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"ad66c90dc973876b\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"e4a78272365a19e2\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"78fd654d120f0904\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"6ee7498b10b0d1c4\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"11af10dcbbe0f8d4\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"0c6db980c95945c9\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"1304009affe257a2\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"ba850f70821ed390\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"3d63d3326cffe786\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"be79bb6ee8c8de25\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"3b58a987a1ea8458\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"1f308492f8351b39\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"4b66b9e31f6f5149\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"f86bfc3f94f86cc7\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"051b4536c90cc71b\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"fdbea8d751b07642\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"16886adeadae429d\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"29adae0daacd5dbb\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"08e2e395b6a36a0f\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"e684223aa1cd71aa\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"72ebf3aa24d93ea9\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"3fbf7cfb95f12912\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"6ea220c6278f79a6\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"439895715aeb145a\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"3339e7e50e1b0dec\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d0ee101ce0be357b\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"ba8c2c0a8edcbf3c\",\"/knowledge-medium/src/plugins/recents/index.js\":\"54208d1a8034fa0c\",\"/knowledge-medium/src/plugins/recents/target.js\":\"74ed55e9a479bde4\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"7863e1aaf5c07a93\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"0a2746ebcbf9a54a\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"eab69970694c6faa\",\"/knowledge-medium/src/plugins/references/index.js\":\"cf92dd106f15b9e7\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"b76c0a36e26f404c\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"febbef2262ba98b3\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"b70791bc0e836390\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"1764b446480501e4\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"a3ecdddddd6865d7\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"4a44e51d9114c189\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"3cfc072c9569c274\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"36aa52534efffc38\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"62b8f8411fce8caa\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"6d2b62ccd0c80b1e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"55a2963bcfd1b168\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"25938b1433215daa\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"10bb0c98e7845d33\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"6dc77bd14760545a\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"eb255840b751e65e\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"0341d1a6c7ae7101\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"10fa38be3fee7216\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"b6db153d4c840189\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"4cade39311241b4a\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"27d4ae5243d70648\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"b5523939e42e8c43\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ce9f1ad4a060d168\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"b1743c702b8b2fb4\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"11499ea83c3a921b\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"4e0b074fd5e525e3\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"5786f0cf4d71df53\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"4fa412808f0d461d\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"ad3f1ccccf4ec4c1\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"3393895753792f35\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"0a5f30d85823fc31\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"2b9b4c553b0f257e\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"a0c458cf1a91b094\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"0c3576b0282bad96\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"4aee8468b3fda852\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"eefd535aa5585831\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"d87b1417592e3733\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"1c019a31ab2fd76c\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"199aca4b8368b81f\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"b4f0ba4e054c532a\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"82745d9eef00ab30\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"720e9e77aaef9ac3\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"9e680eb6123714e9\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"1e07ec928430a52a\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"a84a62569920aae2\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"828b54e68628e506\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"8b464fc9f2aea2a3\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"b4b2c312080c46c6\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"fb5090a4b159764c\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"30dcb1ffa67c96bb\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"906adb006514d753\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"4610049640370bd8\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"1fd4960ba476c3aa\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"cc16ab902d904e37\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"89b672f9ec9e9263\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"339277258d197222\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"6dd4aa291e08b8c7\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"c204185df1c4e349\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"1ef6330782ed58ae\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"7fef36edefaa6e00\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"931dd5994bb59ce1\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"eb44b2e76e2fd3bb\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"4466fe29b94c4458\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"0dadafe3e89f3f01\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"9441172124836be4\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"cdccfa078f1a38c2\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"4b616a4c0f9c43da\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"eb24707bf9f44b51\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"27a792508da167af\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"849ac1a908824f74\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"fc4ccd46e7118ea8\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"cf3e8828b0287aac\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"4c34eae1b623cad0\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"2f10e575a34e97eb\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d075af419d96f500\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"918785d417460121\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"1fc5744ad76d75f9\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"3b9690b4a434b2bc\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"64fc5e8950c7a4d5\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"656f05edc8ac2271\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"3d81b38bf3cfc136\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"e4af12977d5172f7\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"e5517ec5328a1e67\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"6d1331ad729e4c0c\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"efeabe10a95cda3c\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"8b27c6dbd770be7a\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"17a02bebada87aa1\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"44bc5da5b83416f7\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"2f88b77db27c3488\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"ce4c23d3753d0d1e\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"e9f99701f024e674\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"4b90f2c0ffad30c4\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"8fa33314c333a479\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"ae35eb846b14c7c4\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"30e46c9b56bef041\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"cd3318ccf7c8b019\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"7bf3f7dc4078843a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"146249fc41be3a48\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"820b00b0d6b4c88a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"9fcd04fd36b9540b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"253e96be1b5687a3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"e0f530c41aae0e18\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"5b81d5934437f9fe\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"a0ff262e37aae797\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"92206e624cb3721f\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"f36881ad7ce9dd39\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"e9b00bff3328ccf3\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"97b5d99594ba1a9d\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"be0d6cfd089d4e67\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"cecc6aac783674d2\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"9863458933eb37f9\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"2b2774b09977bd4d\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"f86592d78a614709\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"9ea18e45d6119689\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"f5beddf0dad9b6fc\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"afd676e9709a7b26\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"fef7ac55b77cf8eb\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"b7b84bf58553685d\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"477fefd1e2b8ade6\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"57c37ed7b84cb905\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"10213bb0f21aff27\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"343f85d34723767d\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"d847611f7104f530\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"5412cf9f0308b9bb\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"ee815f08ba2b6a41\",\"/knowledge-medium/src/plugins/tables/index.js\":\"264c3c353b0dc397\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"c974aadb7d84550c\",\"/knowledge-medium/src/plugins/tables/model.js\":\"7d4acf50d485f7fa\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"d7caa2da84d90477\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"a37514c140557756\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"22bc46c6df185f73\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"b0d61da17399e74a\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"bdc3ec50da400440\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"514d91dc30772ad9\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"f1015925615dbab9\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"cf6bd19743a5377d\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"6dbb4df65d4b60d9\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"0fe5a2f863fdedc5\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"696b874955b6b25b\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"f711ca3b60207168\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"ad274b1bdc551e26\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"57f1757f0ce0e5a2\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"ad055d7c07a7288b\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"2d49afeb31cb7dc7\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"54f6a0ee0124d1dc\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"2759cd811e44a806\",\"/knowledge-medium/src/plugins/todo/index.js\":\"36005a807fbfe665\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"0a125a94492f059e\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"5d9a259cd4823bfa\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"918b75c0f91343e8\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"74696d89f2810713\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"92286a3ca115debb\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"4c4c15342884aaff\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"4f635baefd8b7b2c\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"e52e11dafa962dda\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"697c07fad948ffcd\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"428520e44bf9e3a4\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"b6de828de1a547e2\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"787dd85ab3fbaa4f\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"91173876d29777ec\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"bc7e77a4a5d23594\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"16f76c411b65cb24\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"6bf7551a7db350ab\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"b3222e661dabd381\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"7c00f4b45a5dad15\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"20c9a35f34185ab7\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"b9b3bd9747f72cd5\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"088d0bcafeb5d4a7\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"a37fc1d83a2c021c\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"b04bdb36a0731ad3\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"b29f95decdaf8ec9\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"9e116affb82310cc\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"773d6e393328a9ab\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"8a45e2a7f23648f5\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"9e6a182b3522e811\",\"/knowledge-medium/src/registerServiceWorker.js\":\"1aea8d6ecf7cdb4d\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"a937f1711cd11563\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"7d36d6d0671c43e6\",\"/knowledge-medium/src/services/authStorage.js\":\"f049a1bbcd60a561\",\"/knowledge-medium/src/services/powersync.js\":\"31e422215111e155\",\"/knowledge-medium/src/services/supabase.js\":\"8e65050e2be87a30\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"a64a4c247708fb67\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"fade6439ea974077\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"ec109d0417acd972\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"dceff987bb2a1161\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"654cb2e54a543233\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"fc705d626445d588\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"f26781adf6ebe369\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"2c73be2a80bc4e92\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"693d195e871cd531\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"1608cc3b76999523\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"57ff3a4efabc3aa4\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"86f5744f864049bc\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"ee8b2b3c415250e9\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"f5c1e73c826c0fee\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"d0e6bd55fe3f4e10\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"ec08328a79988ddb\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"efb815cf5afe9edf\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"795bd0d012cb855a\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"28766c4e8598ae3d\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"e0f016c6fcc6cb3b\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"9e949a82dd271649\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"ec3e27a931c7b2c4\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"3bf42c2ddac720ba\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"7ac49bf5764e65ec\",\"/knowledge-medium/src/shortcuts/types.js\":\"9a4781dc20e166e3\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"514e45af63066bbe\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"ed937f9c34b33026\",\"/knowledge-medium/src/shortcuts/utils.js\":\"6a90a220495a0ecd\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"6ff31f6c326d60dc\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"caa9ee017706a324\",\"/knowledge-medium/src/sync/byteTransform.js\":\"5d817e2532387c76\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"282f3912e60a7a98\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"d4c4eb5db0ea959a\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"12f02219f4b8bb86\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"18a1c303e93f7366\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"c4d6c9731208d326\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"713788173a5b22b8\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"c553b1c3fa00784c\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"2e88ed682031b7b6\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"0d8c0d5bde79b71f\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"f4b67c285618aeda\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"9914cfc4e52178f6\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"e72c576dad3a64b6\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"cf1bdec7b7e8e342\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"cbf4ec969cdd31b4\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"e4cca16fbdd86f09\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"c2ec50bde8fbce5a\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"d6b62a5a3be80a35\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"fb3f610298719ea0\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"f57eaf46b29d3014\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"5d84f52299aff88e\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"2476c0fdbd893a8d\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"0ee260ffc27f7f1a\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"0776d6aec4d207f5\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"72f8e41491a1b0da\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"b1fb7ac064c88957\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"f5c5f770a7f9c6b6\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"9042f680b1cdf60a\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"e6e927f754735fcb\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"65bbbe53d7a6d66a\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"e7d77817dcdb91be\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"da40ffb156288a7c\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"e194ea274855438e\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"e17d9d0d82adba4e\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"e5b595047517f64d\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"5d833c7dd3bbafe0\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"278a8fcc3f735493\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"500af4dc8af3cf0b\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"4b361e0c5b14bf6e\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"9b7008ebb4dd91c4\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"be9aaaa24fc3f30e\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"0cbd5e60a518fdca\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"00be7fb39e030492\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"42025b298c304af4\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"ab9b2b276c882bb7\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"d74fada5b26d0751\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"951bc3fc2b19de1f\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"0cb6dc77120f41b6\",\"/knowledge-medium/src/sync/transform.js\":\"8808e48e12edcfe7\",\"/knowledge-medium/src/themeBootDefaults.js\":\"e4959e856840d672\",\"/knowledge-medium/src/types.js\":\"c99c2a3e7e32d47f\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"982ab9aa1495b4c1\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"9e5543dccc1934c9\",\"/knowledge-medium/src/utils/array.js\":\"e6a02bb0ef3514f4\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"38d767ef2910b5a5\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"1a70d5667f0f5475\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"c757cad714c77b34\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"98be46dbd100820e\",\"/knowledge-medium/src/utils/callbackSet.js\":\"e9ae72e555e285ef\",\"/knowledge-medium/src/utils/clientId.js\":\"fc9184f3f1e9bea5\",\"/knowledge-medium/src/utils/codemirror.js\":\"581df7788abdab2d\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"a2e02957816ef6f2\",\"/knowledge-medium/src/utils/copy.js\":\"9c72180c7988bcfe\",\"/knowledge-medium/src/utils/dailyPage.js\":\"777ba78bd9f60997\",\"/knowledge-medium/src/utils/dbForensics.js\":\"de6a887a2be57db6\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"3f6f09b9d4d3ddcc\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"8aacb901e27fdc8f\",\"/knowledge-medium/src/utils/dialogs.js\":\"26519e4e5263b89e\",\"/knowledge-medium/src/utils/dom.js\":\"311bf11e2caf118f\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"dae2a215704b2a26\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"bb12bdc06bf94db1\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"efc68fe11c410dbe\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"f49e4dc46ffa566e\",\"/knowledge-medium/src/utils/flipSlide.js\":\"8b5911cd894d1dd8\",\"/knowledge-medium/src/utils/fnv1a.js\":\"005b92b60dbca340\",\"/knowledge-medium/src/utils/formatBytes.js\":\"f79840657a1656b2\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"ac6a54641ee424c0\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"4b0ae1b07013a781\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"a76ccbc6f36d49f9\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"2e387ad038e9d300\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"507b5d8e0d07396b\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"564d77cdb5b55e4a\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"d02adc031839f6f4\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"e8d291b868780db7\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"bf15ec2f4e3bbf2a\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"64a74136df2ff34f\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"444e1fc3b317025e\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"f85a71d73e6de3a2\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"f572b1ecf135466c\",\"/knowledge-medium/src/utils/markdownParser.js\":\"c8a7d4c7cb793516\",\"/knowledge-medium/src/utils/memoize.js\":\"f4587ce16c807c61\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"aa56d6126246e962\",\"/knowledge-medium/src/utils/nameList.js\":\"79384a3c6a063985\",\"/knowledge-medium/src/utils/navigation.js\":\"6f189a6488f980bc\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"6b59218ada52b575\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"704480c86dbde10d\",\"/knowledge-medium/src/utils/panelClearance.js\":\"4ad1d1ea0185edd0\",\"/knowledge-medium/src/utils/panelHistory.js\":\"702771842d158dbe\",\"/knowledge-medium/src/utils/panelLanes.js\":\"9053f278842c3c2d\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"ed7c5ea4d5d0d9d8\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"a69d709cd80a178b\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"60c28c95431f6d01\",\"/knowledge-medium/src/utils/platform.js\":\"9b7258021f5aa6f6\",\"/knowledge-medium/src/utils/pluralize.js\":\"05c2efc5bd6829eb\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"17d19c4bfdef0a04\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"11ecffc7a9134041\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"11dc98531585f460\",\"/knowledge-medium/src/utils/react.js\":\"f40a3b4e66e96e3d\",\"/knowledge-medium/src/utils/relativeDate.js\":\"ababb0a2d022b512\",\"/knowledge-medium/src/utils/relativeTime.js\":\"fb125750e625b6fb\",\"/knowledge-medium/src/utils/renderScope.js\":\"1ec0ad7a1472b87c\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"6276277f7caf8261\",\"/knowledge-medium/src/utils/routing.js\":\"9855e44a3816367f\",\"/knowledge-medium/src/utils/safeMode.js\":\"767cb9bb9a32f42b\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"c90956c9fd32e671\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"bea3c539a37caad9\",\"/knowledge-medium/src/utils/selection.js\":\"35e285837a4a9b93\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"fd77bc414b28980c\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"34f92e4ed9cdcd2a\",\"/knowledge-medium/src/utils/state.js\":\"98e58ccef7cdeb13\",\"/knowledge-medium/src/utils/string.js\":\"0014566bc3d5711b\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"2bf1a6f82d39573e\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"58af666843a38235\",\"/knowledge-medium/src/utils/toast.js\":\"d4c69728aaaac4cf\",\"/knowledge-medium/src/utils/toggleStore.js\":\"c1aaf30bc1f48dce\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"a2cc3f98b9134b86\",\"/knowledge-medium/src/utils/userActivity.js\":\"b6b690fced3e0c2a\",\"/knowledge-medium/src/utils/viewTransition.js\":\"fa8984fce928ecb1\",\"/knowledge-medium/src/utils/viewport.js\":\"ad2207dc6acb7d71\",\"/knowledge-medium/src/utils/webLock.js\":\"90353abab15bd5bf\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"15180b31d6f99ccc\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"515e9733465913f8\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"fcd5ee5a98515e80\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"06d9c64131e38bd7\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"37bf682ef6735353\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"454586692fe3ec1e\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"f7d0173aeb120d73\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"07cf27cd2ac444f7\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"5febf0c3c62ccc81\",\"/knowledge-medium/src/vendor/react-dom.js\":\"53ef355dbbf5b677\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"9805f6a2d735542a\",\"/knowledge-medium/src/vendor/react.js\":\"8b1ed1b296e1f1e8\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

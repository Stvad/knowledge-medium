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
		buildId: "15c3348829ca-e4de4210",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"24edd5caa64120b5\",\"/knowledge-medium/index.html\":\"24edd5caa64120b5\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DRyGLMes.js\":\"72aec35c7c9f6fac\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"11298eb2cb7fccb5\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-LCyneREo.js\":\"9cfbd138e0f24aba\",\"/knowledge-medium/chunks/FacadeVFS-BcKf_Aeq.js\":\"0ecc9d2998ede533\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-D_n9mX0Y.js\":\"defaaec9389fb9b0\",\"/knowledge-medium/chunks/MemoryVFS-BtBvRgGO.js\":\"033f970561bd89b8\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BrdP84g6.js\":\"ed715a78d065b01f\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DcADTWf0.js\":\"04eb58245cd651c5\",\"/knowledge-medium/chunks/Preview-B5eM84zs.js\":\"8fe66192db2b261a\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BcXdBsa5.js\":\"97404d5948f88a76\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-Co8ReSu-.js\":\"9fa71a50a929cf05\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-D-zqM67q.js\":\"246ae1f77b6ad89a\",\"/knowledge-medium/chunks/freezeExtensionImports-Dnj6Uy5v.js\":\"2a5c07ee996ad4dc\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-B2Jo-RPd.js\":\"94a98d74dafaea50\",\"/knowledge-medium/chunks/react-BNREzcRx.js\":\"51d075c977d6510a\",\"/knowledge-medium/chunks/react-CaxKtKge.js\":\"56bff43127df4ac2\",\"/knowledge-medium/chunks/react-CqF0ZpjM.js\":\"46be8ea6b2af1802\",\"/knowledge-medium/chunks/react-CrFi4Nv7.js\":\"0a4cc224fd7cc1c1\",\"/knowledge-medium/chunks/react-DtqNWcWy.js\":\"18290ec968f2d986\",\"/knowledge-medium/chunks/react-Dyn8HDlr.js\":\"2f5aa0affbf08984\",\"/knowledge-medium/chunks/react-_9Jir_7R.js\":\"41b289ca6a04dc55\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CRZT8mT1.js\":\"8a9c3a6169db96a2\",\"/knowledge-medium/chunks/react-dom-server.browser.production-DOUIjaYA.js\":\"197b5100928b9bc9\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CSIrbqA_.js\":\"e2865ca85eeedb1f\",\"/knowledge-medium/chunks/server.browser-DxDKjnYE.js\":\"36ccd56e076e90ec\",\"/knowledge-medium/chunks/textarea-U5ovBjWy.js\":\"be33853946d0cd94\",\"/knowledge-medium/chunks/ui-Dy0u3_43.js\":\"91f89b53aa43ae81\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"850d387f54d9b54a\",\"/knowledge-medium/src/appUpdate.js\":\"5476a863437d1132\",\"/knowledge-medium/src/appVersion.js\":\"713f359918b6b3fa\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"208b6e4c85885aa3\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"5fe1dc63e1dbc155\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"28d6260a18c679c0\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"de32253d65406442\",\"/knowledge-medium/src/components/BlockComponent.js\":\"d877636b8021f346\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"b961973d535bcc70\",\"/knowledge-medium/src/components/BlockEditor.js\":\"5fdbfae418a55bd7\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"a5851901afe76912\",\"/knowledge-medium/src/components/BlockProperties.js\":\"f3ccc11db2aa0624\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"4d8d0563a225729f\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"8f4f04cd956fe811\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"30be736e2b12cd2e\",\"/knowledge-medium/src/components/DividerHandle.js\":\"1dc767530c54111a\",\"/knowledge-medium/src/components/DraftEditor.js\":\"9331b520cb8e3d42\",\"/knowledge-medium/src/components/GutterPill.js\":\"7228794f4d5d6763\",\"/knowledge-medium/src/components/Header.js\":\"16a93ec45fb514eb\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"8cd1bde5736221ef\",\"/knowledge-medium/src/components/Login.js\":\"08d38e366ea51724\",\"/knowledge-medium/src/components/SourceReview.js\":\"dbd00c09c2e5d187\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"1131434c62f6bb1f\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"8f071645ea8c8813\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"8fdeb9fa9ef845bc\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"8aef45bfdfb0de7d\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"e3f21df2ef32af38\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"e7e5133986694963\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"6a86fca9bd0b61f8\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"a769df5f38fe0895\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"691e1d62b410bf04\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"022dbd89c8960327\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"7ba8d94de0805739\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"e20facdcfde14811\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"1706927554905d81\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"bf74b9ab85a59626\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"dd480c5d18356972\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"1fb4dda796ab1d79\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"eaadfcb10725f743\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"61311dc031d83537\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"01e0042e392eae5c\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"697e7dccab2649ab\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"4dff16ac6fa8ca77\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"89ea802eecc91567\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"eafa80ef683c51df\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"d3aec08c16a7be1d\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"773aadcb887f9dc4\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"62f4cbc873d17325\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"d9bbe2f9ddb9a5eb\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"ac0308aa716916ad\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"5495c514701a4cbd\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"97e9a5227b053248\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"f8dcee98caeb7e88\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"fc2412eb98b05a70\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"dbbdf828adf9e2fa\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"a759f66bc8f2e071\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"f7f44577fc3a4343\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"5e45f77298a496e2\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"f0b3268c6d83f3e4\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"7a4b6a402d6088e2\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"7bd6a5dd6a98abf2\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"660c94b15a129e0e\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"50dcc529dd2a74ae\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"80ccbe50d0c408ce\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"1bc424adcb01a16c\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"9d1a143a24a33c3a\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"06f1219b9bed5736\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"bec8400c40faef9d\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"a4cacb72d5943ac6\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"7250140625199c30\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"f6f4dbb714441999\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"14830770f05c2ac2\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"1b0e0b555198ab2c\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"44cd46ce2acabfb5\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"fa19fc8dcf949d37\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"18cf64c9133b2c35\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"7287296b00ad40ec\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"5009a56450c9e7a7\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"45d38cd1c5a98a71\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"0a06fbcc99899ce8\",\"/knowledge-medium/src/components/ui/button.js\":\"6e4b014c8a7a02e0\",\"/knowledge-medium/src/components/ui/card.js\":\"da43fba68443fcd6\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"a70f0b902226bc00\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"50f86b89b88d21f7\",\"/knowledge-medium/src/components/ui/command.js\":\"f87ff8434beba6c3\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"c393728170339d7c\",\"/knowledge-medium/src/components/ui/dialog.js\":\"1241f51953bfabed\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"1147f5f4eb0d1b2c\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"c26294460c2715cf\",\"/knowledge-medium/src/components/ui/index.js\":\"67dd63a59c9297a1\",\"/knowledge-medium/src/components/ui/input.js\":\"dfd622ee48f950d7\",\"/knowledge-medium/src/components/ui/kbd.js\":\"6af7b7cb3ca1c68b\",\"/knowledge-medium/src/components/ui/label.js\":\"34c8e8a6b0ad79bb\",\"/knowledge-medium/src/components/ui/textarea.js\":\"a5127eff93c01b14\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"f6ec9dc2160daede\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"946f2bbc0c11dbd4\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"5e47dac275c74ad9\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"98f8b4897fd45184\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"0107c5b3be864ed1\",\"/knowledge-medium/src/components/util/error.js\":\"0331332c93004820\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"d17dee95553dd5c8\",\"/knowledge-medium/src/components/util/suspense.js\":\"e65e2e675aabcfaf\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"15e3c784dfbde825\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"fd4730f245462b64\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"37613efc35de15fd\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"d167118f0d3aa5ab\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"794b7428be9a6e12\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"710f3ba4f901fdf9\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"88a5ac05c493059c\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"9c4f33747967c507\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"7dbd4f9493c82fad\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"e992713eb4775c1c\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"ce17c29ea1947422\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"a795eab3153bf534\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"2f9821bd159841b8\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"9357b95570470f15\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"5487721d7efd161c\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"9d903d57152c59d5\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"dbabdee2cb682ff2\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"a76a0a08c4918459\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"9709f25a102ec893\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"1cd8d9580ad295b4\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"7ae849e8eba25b92\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"ff4945696b9108c7\",\"/knowledge-medium/src/context/block.js\":\"d0f0319213a20ee7\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"d72e4d6683e279c9\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"e58bdae0d3fc9458\",\"/knowledge-medium/src/context/repo.js\":\"23a564f35e7ddc61\",\"/knowledge-medium/src/data/aliasClaim.js\":\"390dddb683c20aac\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"ddc4f5d43b02e1c9\",\"/knowledge-medium/src/data/api/blockData.js\":\"e6c6d0b9f7ad5d58\",\"/knowledge-medium/src/data/api/blockType.js\":\"5120f4b7804460d0\",\"/knowledge-medium/src/data/api/changeScope.js\":\"2bdc7d613fe397b5\",\"/knowledge-medium/src/data/api/codecs.js\":\"ebeb779abf8fc96b\",\"/knowledge-medium/src/data/api/derivedData.js\":\"7f51bc822e5da415\",\"/knowledge-medium/src/data/api/errors.js\":\"8703e80dc3cbece6\",\"/knowledge-medium/src/data/api/events.js\":\"d41c18ab974ec7d4\",\"/knowledge-medium/src/data/api/handle.js\":\"eec445d80d3b6d5c\",\"/knowledge-medium/src/data/api/index.js\":\"8f1d02a7941ef4ed\",\"/knowledge-medium/src/data/api/mutator.js\":\"d55d896e0d80546c\",\"/knowledge-medium/src/data/api/processor.js\":\"8d46be5b8936b21a\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"596245bf0c483c78\",\"/knowledge-medium/src/data/api/query.js\":\"1f64218f8c5a5da7\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"a100951e835c48d3\",\"/knowledge-medium/src/data/api/schema.js\":\"eec445d80d3b6d5c\",\"/knowledge-medium/src/data/api/tx.js\":\"eec445d80d3b6d5c\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"3518e9869a036c35\",\"/knowledge-medium/src/data/api/user.js\":\"f82a89000d9216a3\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"6f40bb4cf8cc6a30\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"b9d84bb2f658d63d\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"bd94eea399bce690\",\"/knowledge-medium/src/data/block.js\":\"c35b00453c8ac454\",\"/knowledge-medium/src/data/blockCache.js\":\"b3fcbcddf8b47d88\",\"/knowledge-medium/src/data/blockId.js\":\"f462f97818f952d3\",\"/knowledge-medium/src/data/blockLiveness.js\":\"18bcaba2e0a26006\",\"/knowledge-medium/src/data/blockMerge.js\":\"e454c49877b154f3\",\"/knowledge-medium/src/data/blockSchema.js\":\"8e168717fadaba4b\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"795a409dc5cb92d4\",\"/knowledge-medium/src/data/blockTypes.js\":\"b53a3b32fa0e33a8\",\"/knowledge-medium/src/data/childrenView.js\":\"99c41114dc4b1beb\",\"/knowledge-medium/src/data/clientContext.js\":\"5f194adb95724fe9\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"51e812cf99d26b54\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"dfb224e0f8d4adb3\",\"/knowledge-medium/src/data/derivedIds.js\":\"46b55747fa18e71e\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"74f87e540f7400c5\",\"/knowledge-medium/src/data/facetBridge.js\":\"f43bd6f2cef708e6\",\"/knowledge-medium/src/data/facets.js\":\"def16645e86c020d\",\"/knowledge-medium/src/data/globalState.js\":\"647cc5546f01f7e6\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"e464edd430141f2c\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"f0791aa2d4cce114\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"90cbcd29fdc34929\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"fe044e21022a1885\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"bbf886eef0f9f51f\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"80141a84098fe065\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"9796f0476beaff9a\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"12bd21467f977666\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"2973e0f88b808b41\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"eaa9655d4b792e2a\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"f91328a85b6fd62a\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"8a480020dfec2e2e\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"c9ea49246dc13f71\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"0f47b5f11d4386fb\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"b66bbd3d7e7c37fe\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"793a5059eb55f859\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"78d626cab889c310\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"e8790286258c6670\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"77a5caabf1142b33\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"fddcfcf0151bc643\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"9a5c3987e80904aa\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"5230995336704a61\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"0ad8538f519e759f\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"92b26b90e35034a0\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"2ab42df0e1a717fe\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"f9cb5cb64404a8b4\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"9fb0fc205a4ece68\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"5d17b3e7939884ea\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"a060c94318327465\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"af6ad805d51ce738\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"cc3745cf8ee4e690\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"e54dd355ced59c16\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"14cf871058465593\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"136dc4eed7c5fdd4\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"ba718aa184a5ce1d\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"6c92368a92d279db\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"718817bb20105791\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"d1dd98cdea4eef7f\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"0f2b7613ba519a7b\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"ddfc13adc857f69a\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"ae803862f72d426c\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"d920dfa99f46a7f8\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"96fff8c29da642b2\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"357f35e55a4ff343\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"6f8be1b8a143dbf0\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"11d2ac3265b18f5e\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"9ad73d4eed046f7e\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"201dcb2b8fe57bf3\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"24a294e15a3639d7\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"5d801b57d51304a0\",\"/knowledge-medium/src/data/invalidation.js\":\"686ffea9e464dbfb\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"25e40177cb6297d7\",\"/knowledge-medium/src/data/kernelPage.js\":\"9328eb7156c2c6da\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"098fb2e72729a4e3\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"dc58e74423943487\",\"/knowledge-medium/src/data/localDbStorage.js\":\"e88c06182b7a3f74\",\"/knowledge-medium/src/data/localDbVfs.js\":\"6c2928015f054254\",\"/knowledge-medium/src/data/localSchema.js\":\"2100fd584d2e46cf\",\"/knowledge-medium/src/data/maintenance.js\":\"135b1fb0ddae5579\",\"/knowledge-medium/src/data/mergeProperties.js\":\"c83383120bec9644\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"e56e5908a126b938\",\"/knowledge-medium/src/data/migrationsPage.js\":\"ee5b4ce5f5c30ec3\",\"/knowledge-medium/src/data/mutators.js\":\"7b8fcd01a8958a2f\",\"/knowledge-medium/src/data/orderKey.js\":\"1f7f846c1912ad78\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"ffa8b0d9b73ccfb2\",\"/knowledge-medium/src/data/outlineSurface.js\":\"9bc3a35e48f136e4\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"4664ace6ceaccf4c\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"4bac75a1a2bd91b8\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"2512ac93418ca1ed\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"7e30b5bf953e4ce2\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"ad7975e0eff66dea\",\"/knowledge-medium/src/data/properties.js\":\"9970b3147f619266\",\"/knowledge-medium/src/data/propertiesPage.js\":\"2abae9c575fac9fb\",\"/knowledge-medium/src/data/propertyChildren.js\":\"b6fcc7957eeb60b9\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"e97dd17a1124c9f2\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"008590663c480dcd\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"0bdff1ef1df436f6\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"2584a6f96f6ef6b9\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"2ff3c506861e8ddd\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"610695130da09164\",\"/knowledge-medium/src/data/propertySeeds.js\":\"1771f6a40d1d3f7a\",\"/knowledge-medium/src/data/recentsPage.js\":\"9263a6130405dd55\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"d93b385e26ca6d07\",\"/knowledge-medium/src/data/referenceBlock.js\":\"0c7809db96e2f5be\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"48e54656efa69ba4\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"33cf0f3fcfe8936e\",\"/knowledge-medium/src/data/repo.js\":\"1e4cb80924d45355\",\"/knowledge-medium/src/data/repoProvider.js\":\"ca500f2bc32760e9\",\"/knowledge-medium/src/data/rowProperty.js\":\"4826a5f25e690b8a\",\"/knowledge-medium/src/data/searchFilter.js\":\"4391562d12c2b2ec\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"29735af0aeae1e88\",\"/knowledge-medium/src/data/stateBlocks.js\":\"a9788874bcd11811\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"1911cde2b2024522\",\"/knowledge-medium/src/data/structuralInsert.js\":\"fa5a3df82b6e3893\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"aa21069ac69e0806\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"f6ccde825db437ff\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"2083136a63be36b7\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"620e032cd3b7bdea\",\"/knowledge-medium/src/data/targets.js\":\"7fc7fea252ebf2d7\",\"/knowledge-medium/src/data/typeColors.js\":\"de715ac6cd3feaad\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"55f3fb4d521a59d7\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"7b9e1af36303319f\",\"/knowledge-medium/src/data/typeExtraction.js\":\"bccd4b434e3673fe\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"9721ca5459acbff2\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"2e9a731064a04e7a\",\"/knowledge-medium/src/data/typeSeeds.js\":\"bbec1731fec6121b\",\"/knowledge-medium/src/data/typeTagger.js\":\"e730dbf6fb264c76\",\"/knowledge-medium/src/data/typedRecords.js\":\"d2e8d1b3905d8a3c\",\"/knowledge-medium/src/data/typesPage.js\":\"7ed6c8c5be7da2d9\",\"/knowledge-medium/src/data/userPrefs.js\":\"a300493310995caa\",\"/knowledge-medium/src/data/userSchemasService.js\":\"3630796c6d8851d2\",\"/knowledge-medium/src/data/userTypesService.js\":\"2b406950980ebf8f\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"c59919cf6ee9eca4\",\"/knowledge-medium/src/data/visibleChildren.js\":\"1bdd3f1f555ffe2e\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"5c1127fb5e5038f8\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"4e65c9b7f9fa9542\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"3266fa0ef3523469\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"b8ebda857581aff4\",\"/knowledge-medium/src/data/workspaces.js\":\"b85eda97f6c0dd31\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"62449be350b12973\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"461c60e154496f34\",\"/knowledge-medium/src/editor/atTrigger.js\":\"4712b11af20cd6c5\",\"/knowledge-medium/src/editor/autocomplete.js\":\"7861f4f7c1ab3d7e\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"78de0b1b76382ab3\",\"/knowledge-medium/src/editor/contentFlush.js\":\"af985a830cacae8e\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"6b31fe3dd56190b9\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"b92e2e77523a30b4\",\"/knowledge-medium/src/editor/insertImage.js\":\"e93fb3a0a5895127\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"2e4438f1fb726f36\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"3f5d0e47075d36ff\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"b6e93f7ad8784bcd\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"61f722461d39c959\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"929a34d5c78996b6\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"c9d23736c2764180\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"54febd7cf735abee\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"3722009e9f53509c\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"f35437fc772c9892\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"d75a22eb8f0679ed\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"5c72182c5bddc976\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"6ba1c209f2e08bb1\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"3f6fe6b2b01b0295\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"7dba5776ca63da02\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"26915b69b4a13d4a\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"d6c784120b9b438c\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"8431529ee7088cbe\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"dc3224f57e1cd36e\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"3eafd1dd836dfdcc\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"84fb11a963e173d7\",\"/knowledge-medium/src/extensions/core.js\":\"3d579b2cafe4f6ba\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"1eddcbfa25bfd7ba\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"86341d8ed3cafd88\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"0059956b367b1395\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"b6724df25dc950b6\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"433cba59f289bf38\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"952090aef3672ef7\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"80754416e159e5bc\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"06aa95ea9f86f778\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"0c11d5e785fa4b35\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"ced255cdd4bedfb5\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"477211c344e66c35\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"0443911d553bd67a\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"b5a14632c6c2723e\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"416f13238d3345f6\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"4176879cc82be11b\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"2359f77daccb2023\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"bd1840e87acf7034\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"95bc5e3ca298076d\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"a0b62bef0d9abf56\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"5b874d51f44f9833\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"ac840dcc96842443\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"8191456f289fecf8\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"9ebe659813127022\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"8a8b4d3771bd95db\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"9ee0382c0bde0159\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"1a811b7047edb1bd\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"cc76bdfb67439ca9\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"0f9a3b4776ca2d80\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"6cc9d5e5f1f0fea9\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"a9e056e01ae657f1\",\"/knowledge-medium/src/facets/facet.js\":\"aa022b2ce8330a4a\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"e589dd0451d60b88\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"00bff4df43f40459\",\"/knowledge-medium/src/facets/togglable.js\":\"92b9ced0e8fc7341\",\"/knowledge-medium/src/facets/variantFacet.js\":\"a1ce2699e53c493d\",\"/knowledge-medium/src/facets/verbFacet.js\":\"4d9af8b0609f2359\",\"/knowledge-medium/src/hooks/block.js\":\"a2447f69db22ecc5\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"8a7e22f5442d70a8\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"369354edc231747c\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"878e7bfaa3c5d01f\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"f1b6205be4332032\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"52475c74cb7a30b2\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"d427d028825c2d88\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"45d880290ea7b687\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"5bc8ff938b324742\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"803d4689855cb290\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"d1393012f09eee86\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"182d6649929d065d\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"50d9eb86932cc46a\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"b0e908db9127c879\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"f96bf5b797f391dc\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"8fbfa450b3bc1bf0\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"e5e3dd5179ff4ea7\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"f8f2f62691f1deec\",\"/knowledge-medium/src/lib/utils.js\":\"a99703c283f6298e\",\"/knowledge-medium/src/main.js\":\"16cbb220ab9cff68\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"ad438fc8a8d16956\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"878f77d64a80586f\",\"/knowledge-medium/src/markdown/context.js\":\"cd9f3fe5665793fb\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"ee087c1ca1061e9b\",\"/knowledge-medium/src/markdown/extensions.js\":\"dd87d94eb9566021\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"2db41e8cc089c889\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"2f60580e9f4195b1\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"2ec515c96acc5ccc\",\"/knowledge-medium/src/minimal-editor.js\":\"5b3ef9581223e5dc\",\"/knowledge-medium/src/paste/armedCut.js\":\"dfccabcee8e4b55f\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"a19d213da5b65b10\",\"/knowledge-medium/src/paste/clipboard.js\":\"e920e1db38457ca1\",\"/knowledge-medium/src/paste/decision.js\":\"30bcf54f04b67dd9\",\"/knowledge-medium/src/paste/operations.js\":\"4482cd5e9e042605\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"6edca9808c98447c\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"e9bb6fcc5e73bca0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"8390a5b78bc4c786\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"85a3d3a426031594\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"88bc10e5d6386c13\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"aab760c87f169b5e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"393bebe501d1be44\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"d3a2bb1fc104c012\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"8286ac5d33542fec\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"1d56e73d63cfafb2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"6dccfa3a0cd99bef\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"c65e6d9c71633cc8\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"70e3e6287f394b0e\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a4c4498d2046eb99\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"1483ce36edf03217\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"d2c7623adc20d287\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"b945665bfefed94a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"b593191c74568e23\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"7a21a6c9cf7766bd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"4345a904005c78ff\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"0d33d94be377a23e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"afad8b5d8e6a5975\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"fcde9aeb26b03999\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"91af0be0743e247d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"8c25bdc253d6e925\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"3ed2acc2015b8820\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ef20f7d1c1676739\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"448a3b6bce0dd578\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"84cb2e8dc7f58404\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"af7e794e7d440c17\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"b21d15b02bd00283\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"66b384e5584b336f\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"d879433301508fb8\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"49878d9ea1216182\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"be414ed2c91ae96d\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"49803996cdb1f64a\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"0dd4e7eff2dc8903\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"49a908404b71851b\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d10dad3f24361607\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"523b53baab8d6ff6\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"59a85815cbf7dffd\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"68c2b18937024e26\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"a58d7a89ad0da3c3\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"565b678db5547318\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"e30341ab407dd07c\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"efd4499640197fae\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"1ffa5ccaa642ddc1\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"819807d59a394d82\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"6b8763e7649f551b\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"2101a1b6136eeac6\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"f4b2005652aabdad\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"ac0207435c0b818a\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"49c82b064b663ebc\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"25bc15ee6bac2022\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"b60423024417aecb\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"18b0c5a331e3bcd0\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"5d1e12f26bcb7152\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"adab026570d0fb55\",\"/knowledge-medium/src/plugins/alias/index.js\":\"52d9c89b2c60680e\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"785dacaf5faaef53\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"e0f0ddc35a82c85e\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"31b80c0e3e558370\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"9163a88801f64b19\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"bbcad03a4ff6ee5f\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"2ec0b19aee776f9b\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"76f71df1c9ea47d2\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"9058d90fc1d8647d\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"7d9b4c502a3ea319\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"47178fd5feff646d\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"a8755cce1cfb6164\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"4518724341cf9997\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"b224113ea28faf2e\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"9048c136580bcb62\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"76115c0742d494db\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"4bfca7ae3836f97f\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"80b6c6e84f6c5573\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"c64b6e766928049e\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"587b540656bbaa4e\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"9f3060507cc8f39b\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"1439785475482035\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"7742fde8d3cb3112\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"c9101f8bf195ee40\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"479b1c46a1dfb643\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"4efbab6353c7d270\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"af8c942c254377ff\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"74f36863bb601f90\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"be3f25f508085ef8\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"6ddac1baa3674315\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"183700ce35555d74\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"ddf9ccb8fbaa2c20\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"1a15e4420b36dede\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"8b0c0a424a38f41f\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"b7e5888a348777fb\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"22c3ec464c9f71d6\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"3aaef8702904b786\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"a420a3f2e30f4ad3\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"a07938e42de1ee3e\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"988e1e87dc55478e\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"e0fbca5b09ba86dc\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"e50641d348c6f90c\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"006db30db22a26e5\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"4a91ba555cc05f74\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"dfa672298e234b23\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"b65c74d469d70c41\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"ce6bddd52093f850\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"ebe5cbea4c63ccd9\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"c1b8f3222b728f3a\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"368da153cc580e52\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"b8c5acc9304edc03\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"8d9c28774866ec84\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"697a4938350e97d0\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"2881c99945d2586f\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"b127bf0ef95e9a46\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"28a20c8acb41ab5f\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"ce3943cbb5e63643\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"952b4aa93d93bc9a\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"f37a97e320418800\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"958b51407278436d\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"9e28ad9c21c5ba66\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"52fcbb220d9ff16d\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"56307432c17860b3\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"86b0dc2ed389fdcc\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"00b8e2c69db95c2d\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"b24957bdd40dcc6e\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"d3e456a0e87c3271\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"9c3e33d205b91cbf\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"cb45d7ed6cd86e3f\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"413aacce314b275b\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"1165348036cb124c\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"a53bc5eaf1fce58c\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"85b7dd4ff2e37f26\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"8d7983a644e74b12\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"e2ce7fb1d6a69b57\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"43a74444a355e24d\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"b66e61ba216bca01\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"482048a13105e4c9\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"9381a89a0666209d\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"18456383bcc6170f\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"5dbec5dafffaf7cf\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"5f67df64b849dad3\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"eebe688729549b05\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"62039114ea63e4b1\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"a61e08a8c7d778da\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"c69d986c65f285c0\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"dd11bb4b411f7e61\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"126afc515974670e\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"4cee512861e594e4\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"2f865eb741207ace\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"867a864a5d7bd778\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"6c290c803db27574\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"5eb9129780c9f479\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"c96d6c0f1350cb43\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"7aacaf76a82d64a2\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"5c7714c2f76b5d4e\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"f78447a790e04d81\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"a372e41eaeba4144\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"8b329ccd9435d78e\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"fb61fde9bceee6c1\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"8134f41f5df9b138\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"db6f40f21ef8052d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"8f2a571f008eac45\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"03ba78ff3a058fcb\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"ca5eeb812053e659\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"d82e8e178dd01dcd\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"47d474b8677b7cc3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"849f2aa25a9cfe65\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"a6faf5a300b63d4a\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"243d52bcb9db8b84\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"68b9386ccb67b9f0\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"7b726e8f88ff4682\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"6f1c3cc711e6a743\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"6c86fb2b2d4ad27d\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"1a57fb472534007c\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"71c897f1db61aef9\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"ffc850460cfa4a25\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"a4b3aa25212f4336\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"233cbdd75e835a67\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"a59abe7ddc222a67\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"c6e4b5d398aeb36c\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"998657e3126bb55b\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"2840dc533ef3ece0\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"3cd299e29f2a255c\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"f55138830b29bc2c\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"ac74193433550e00\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"d4eb02c1e5240ac6\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"1dbbda5629dd49f5\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"e4d57d9953084fc6\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"63a9665064775d95\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"a0724aa044e3b7df\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"a756d42efadef82f\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"dc0fb8bd8c3aa065\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"8e81ef533e435fba\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"342b3aeb4a56f460\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"d31983a6591543e0\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"59a91c954f66f199\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"782a9cf8014e09c2\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"145f67979297079d\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"3ed508ebfff9340c\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"11423a790911fdd4\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"2aee7d1b399f6aac\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"a04721fadb306b18\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"d93ba5eb55b6a87d\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"d5d41c176028f639\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"04d24f4a831f518c\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"5d5b8daacc5f9e85\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"f154a7b503e3301f\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"8a4a44c5730be773\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"1914665713fcf404\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"315b333de222e415\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"0bd92c045a430f73\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"4449db04461dbcb1\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"65d1cd0c92969ece\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"c2f6a0725e892a91\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"2a1e0633a91d8076\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"6eb8ae10b629dada\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"498b3b8c020c105b\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"48551d5bc5c9b6b2\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"4f3ea49e502e162c\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"6af8b2b74b03a3f6\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"251cd003481d4990\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"263a0bf34613744e\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"699a36a54ceed9b8\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"550324badac5c19c\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"c8fd47d0f493c2eb\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"5eab1d6e33f6029a\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"9eb6c7eb3df87aa1\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"17b30fcd5749ced3\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"52951040f93bc324\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"4d856d23e939ef69\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"c1f4bd02a6291acf\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"b3e07af6c17994f2\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"40c09ea6cac75145\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"67404cc59d943b06\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"0b086ca18368e287\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"60b3dc20defbf9c8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a4c5b02657acdf06\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"0b3a093b68aa6f33\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"b5050a2f60081dd8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"860e8046e9c48aea\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"ef72435d75422b2c\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"5fb164a60d2811a6\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"2474ed8c93d2b38c\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"3667fca02fc2ca80\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"e6affefb52065863\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"17f8dd5b05d8beb0\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"48ce6bb143bafce2\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"4342bc88d57dffac\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"998b8fb2286afc3b\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"b111e3722e5e54d9\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"8f88d2921b6503f8\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"1bb745b2bfe679a6\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"4c6f904f4a23a361\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"b38a7dfdbd611e6f\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"f3f5246ab9d55038\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"2e64c3ff30d043eb\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"0fcec53014e4e12a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b75c88497f0b82fa\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"05087fb5d90dbc90\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"557ccce375fa02fe\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"a410597090af075c\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"6c6000d10a7e0e7f\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"b101d16be7d15188\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"5d12976f6cca291a\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"bea7ade297914751\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"3864497e594021a9\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"38b7f67d36937cbb\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"55abbc8d8ec767d8\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"9b78e1c278db9977\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"9d4720be6bf52e33\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"948971137c86c477\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"6107d7cc0653e5bc\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"b8398eebe0fb6c59\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"4e44d20caeab61e0\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"76c799338d075b3e\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"840459c61d1d82bd\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"c5b9f732d8bfd49f\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"4b5ef255ca005a54\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"72fcc3f62ffc1da2\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"05caa25c0795d8a5\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"efa1e5373ee4f2d4\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"42ee918d79ea90cb\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"25289272cf6ef570\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"9ed49a0d83f75b91\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"3b540744c4049c1d\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"df510ebdbdebb4be\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"17eb050a1e9b52e8\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"4a7dae249457c962\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"589632c9ab51b1b8\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"340e49e2c3772ec8\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"1921fb9582bb1bcc\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"3db083db25d6f0fe\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"c09bffb2ba06bede\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"0c3b19b8af5f1fd2\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"efcbb94089b12a2c\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"a24c617dc508550d\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"e98f099c332d2b08\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"82a8a3bd551550fa\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"6e16ae846e1c182a\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"bcce62b5b64f0b1c\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"18835f7c45ba8772\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"a366e91622662791\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"e5be5b00b5e08b72\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"c5338ecd58767c33\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"63c0abb6879191aa\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"2fb5e9d706c79146\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"c0dcb606b8599da7\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"55e4f4314b767e82\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"60d773b9e452f52b\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"404ff63f78c77b06\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"43518b1c7c3b4524\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"d7f7135faebce207\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"63ad8366377980ed\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"11a8296741d67a2c\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"48b02e38065b0d0d\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"3e0876773bd394b7\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"247b1c68049a7543\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"b6314e037f762aab\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"f567bea23c136f8e\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"787a07960895d715\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"8c059924fdcda97e\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"a70db30d16b4df12\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"8b0dcdc7bba26327\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"4a9af4621dc77730\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"febc44b952a1cffb\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"6180424045607cbc\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"70693d0343a3346b\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"a73ddcd3086e5e4e\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"b1875716d2e04d83\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"9a09565bb2c52b2b\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"2ef5c8c34018e706\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"38b6f7f296b4da2b\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"21f9c092a052e6d1\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"4e3d10413bd48d3c\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"70444d8fce7d78a0\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"b350ddd333b59816\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"8ae58483d434e1c6\",\"/knowledge-medium/src/plugins/geo/index.js\":\"a6f19b3dd59b94d1\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"263119ee1405a876\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"a0b92def1e42fae8\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"184d4a5423ed102a\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"23f7450193f05ff6\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"f21db2e3f3e0c077\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"ed4d11a7c8209450\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"de0fa501ccee10f5\",\"/knowledge-medium/src/plugins/geo/query.js\":\"058d0e3488452a5a\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"ba6b80d55138efe7\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"95837a468f16a70e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"278fc07663ad28af\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"994b65011633516e\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"fcb97d364575f952\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"d486036f0281fd63\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"8040a39f1ab9c6c7\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"56b88023038bfe30\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"8a0fd85ed6c35ac7\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"73091176b0a29ee1\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"77135e9a79cbb020\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"9e237820f84631d7\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"f3eeddd8d3dc3af2\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"d30032ba884dc887\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"7b9f2803d42b1d89\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"6f09b103761c30a2\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"2ef59acb9be4fa7b\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"e2e5e7fa2e445d20\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"d55d6a0586d3ed07\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"ab3c60518ced77d4\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"79daa576b59e2646\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"7ee68cd43b38ec92\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"2e6186294c6e9136\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"fed376a178cd2dc8\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"90c50e4394c9f159\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"816ad90ce515c9ac\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"00c89c2f7b60a1d4\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"f963943178748f1d\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"8afeba2151a3ca3e\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"3d70375607e79c10\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"ca6f9a07ab891040\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"3bfd2c3763e6388c\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"7439231b2918b8d1\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"da5d2795107a1161\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"c9ff88bf1463e954\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"266ef4884fdcdaf0\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"15767f4f672229a3\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"8eb4ba9a60d5382f\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"757613d38650547e\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"ecd3e9dfd051107d\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"ba388c13d9e3a402\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"368bde1f53c5f71c\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"2bac35a9b3ac8560\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"17a5a560354c1892\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"0c624f1362e245eb\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"2bfc781a3337ddb6\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"c7d1f4c45d0b3f0c\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"475859e45e4e64cc\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"ff2d77be5607669a\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"7de3e935b117e44b\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"5aa8acec5951b529\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"d85f07d9a8cd8c73\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"407ec8981d29ec16\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"13b852dc19e472e9\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"0cb06bcd4d82dee7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"d17154a6b576c10f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"57db0337fc0d3d4f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"e092af1e5d44bb0c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"30428d0d27ca83a7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"27e8ee03689a3a12\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"9659b301d8305cd4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a97691e1515c41c4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"078c386871542a1f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"7d0d56e734bf8d5d\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"216c578e04e1fe3e\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"0de617d3f8ca2829\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"c29dc1aa6235a2b3\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"ed5d37f2c8abe523\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"d3b90a954bb012e6\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"3e77684d0cd0db17\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"3d32a3c38c2abbcd\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"fcccc718308f1ec0\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"00c3cfcc0c81ffda\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"3cd02c57048bd993\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"d03c8ebc87bb5dba\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"f88c58215f9dd8aa\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"8a75bc40a1713e2a\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"d493b10f907f246d\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"051c731d61ee1ef7\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"5794205bc8e555eb\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"31733e830c99fd6c\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"648553bf161b6678\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"f29b1a2933ffb250\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"786c58a8c632ad2e\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"8e8832b20169f446\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"757101bf67a46776\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"b4d1a35c623bcaf9\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"77770853d9fa0299\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"dbded74b82ff9e75\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"51e96c8ddf282afe\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"c93733a2663ed8a5\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"d1737128180d13a1\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"bd57fd80500fbae2\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"94f4dabfade22bb6\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"df98d0c6125ce52e\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"6a6afd49d6c368d7\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"412ee52d151ddadf\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"776970e96c7984a6\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"aaae5f4a2c124504\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"7ab1d644aca9d75a\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"66dc27a84deaf987\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"23eaba9341fca26f\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"0337e2fbcc79c907\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"34929dffbb8a37bc\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"06fa0ab11056f56c\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"d0a53ca3a18b5534\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"55e27e7a2c861dee\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"dae161cd3196c696\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"9db919707c9fb56b\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"09ea509f9f160362\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"ce957afd275c031f\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"8c1d38961b887a4c\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"5940417dfcc65966\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"f55ec274bac2cd57\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"fb2204a0d2ca2ccd\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"74096d068726eca9\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"f08fbd7c0e52ac7e\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"2a8bcd4fb20e7ab8\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"d5722bed72d46c5b\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"f649a775db199e27\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d94e04aa4d31b908\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"d4cf94866e609aec\",\"/knowledge-medium/src/plugins/recents/index.js\":\"3faaf22db7213f04\",\"/knowledge-medium/src/plugins/recents/target.js\":\"d5bc39405fcf2068\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"c85e7c1ad91df028\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"02b66dca93bb832a\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"e531311a32d5a4e1\",\"/knowledge-medium/src/plugins/references/index.js\":\"96daa1cdc688e562\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"ba3aadb826860619\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"6934b51861dc174e\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"4d58a47c044cc24e\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"7bad8f4f67d00ab3\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"ba641303ba66c4b0\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"aaea7f59de2f6a83\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"26be183f285aca37\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"7b92cdceb4c1380a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"9c06f0bb0f22886c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"45f0264c0c042725\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"a71333ab42e079d7\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"8c4d38188fdca18a\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"83218c8d1343fe6f\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"7fd03e72e1e7162d\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"e827417d87c6beeb\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"2e8704d74dc66512\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"ada264af30995cea\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"16bf1f26d74930d8\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"89c53c59c0da1106\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"45a4e25844c2e634\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"6163594272247c3c\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"f63e8733419f6716\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"9c549348ff982c25\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"eca9a197e96623d9\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"f8d371f5eb69d899\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"3cbfa8ee31b4de76\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"ad5a2354c349b5b9\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"665d94e6de4abb91\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"cada3b59f991c5a8\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"4a1328cc22eabd9a\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"c72a330fb3339d80\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"e368483986438542\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"06d99ad4c2c92c4c\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"a624302ab76f8047\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"57797f1efc0e51c1\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"f610fe872ce9bd65\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"cc5d495d3527f6d2\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"0e60bee83f841c4f\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"81c1aa450dca4b1a\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"dd90eb9bb01e86e5\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"dd99dc92cb38a352\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"bedff1a681989d2a\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"4929ed0c6d2bb009\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"0989c3597f86ed50\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"c1339d57dc9e7e80\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"b662309532830cb7\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"395a5e96bbac192d\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"c0f8099a02ec74e3\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"8d8fce821a344976\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"46a6462459ee1840\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"7abf10699d7abd43\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0e6cbadd8879a5bd\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"4b8a52f373461449\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"9bafa8046c4e44c9\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c279597c402daf42\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"644a781aeb64edd1\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"b0f7161a29f690fc\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"ae716c9466eb917d\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"b3cc6f53d37a9329\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"6e45a31b7bafaaeb\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"de28467103aea788\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"f8fcf4eb3eed5e32\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"56878b02bf63b24d\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"0e15c5db6625a71d\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"a14520734f808e5a\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"24ca834101015764\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"8ab38f3eb1203130\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"858914044c1d8c49\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"a3e54185f7ad0b23\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"88d6aeee917aee63\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"0b1798d7570545fa\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"15ef6c10dba5ae57\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"65bec46e945564d7\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4a7777fec1f3e156\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"973cc0b37cfe0ae3\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"f49e21038f74f2e2\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"73b721f182f8e773\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"e3fd3a16a511fd1e\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"7a91c0d7031e7b5b\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"1e9d4df9daa745e0\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"a6ed4af019ecaa49\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"93704c813d4465d5\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"e94d5cebfc5896b7\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"875a61157300f2ea\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"11998954b96a2d4a\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"625a6c3d53569102\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"e3c0b9f1ca9b1821\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"0ce025681d680de0\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"4496dc966b884941\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"5276e22d94ac668c\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"eb17d1c6dc5f0e98\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"672dcf7047c181d3\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"aa21ca19091cf028\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"12328ff2ee22557e\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"bc7e2e0ba3f78222\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"30f8da51739feb55\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"2a7f5008ab9840cd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"12fffe8b40cb1a52\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"2eca77e5e4e15afb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"c28d6c7a5b935268\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"55a92cc311fbafec\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"55780d60cf2d7da4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"fb745892cf6aad2b\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"bf3e4b41ac580c16\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"c2035e300bf15e8d\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"d2796344063dfde8\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"bd718e01eb3aa072\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"aaa6ec85d2709f77\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"640e0f4efae20e01\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"39ea668efac5e162\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"a5c2bb100835f7b8\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"9552a30360bde0c7\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"d7e5392ef9911bb0\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"695307cbb8938ffd\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"ee1737ff5e92345f\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"d7ac5686c95eb3f4\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"57a8a0ced50b7be4\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"e08323827d24925e\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"85f44b5cacd5f4a1\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"3db9ae25931c4fbb\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"8d358be1fa72d5d1\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"cbf3efac1973c56c\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"414bc2f4698477cb\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"221315a49e91e18d\",\"/knowledge-medium/src/plugins/tables/index.js\":\"bf2bd53ad6470c9c\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"63978672942aa379\",\"/knowledge-medium/src/plugins/tables/model.js\":\"7a03e52463f09007\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"389c9c7e6bef513e\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"b924ee681f83db59\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"3f830046be50e783\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"b33c23a138318cf8\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"24b86843b4f57e4c\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"507f93b329dbd31a\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"ca15a7c6cde525a6\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"1f8db50505a3f3e5\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"9155484ac60c496f\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"b92b976c25d395e8\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"176aec0f52cb3902\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"947091e374f6e313\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"7e4015b3de661f3d\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"dbfead1e5f98f1e9\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"3b3b17dff79c8d84\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"cd2ae758d7d690fb\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"74265c7722fd88ee\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"de253696eac56793\",\"/knowledge-medium/src/plugins/todo/index.js\":\"61a487bd45965388\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"92abbd65774edbcf\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"d799c520bd277cf9\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"e599843e744e2702\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"44b676ee04a61797\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"9fc930fe8b834b34\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"65f9590b2c79c11b\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"6c6c7bb34944bb66\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"caf792ccdcc8623b\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"ea7c74e219b5bc7f\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"08b640b144f3bcbb\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"d7e711c4cfbfcf7b\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"5197a0698ee9e735\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"3b1056d014edc8f7\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"4e0094068ad27cb2\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"11745b74f98b0c4f\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"46d08b540df4681e\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"586a248a5c0d8b58\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"5c44987bbd9b6dbb\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"a088c1921ecde909\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"344bb21c6d215a81\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"bb9cce9d38e3b23f\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"3a8f2bcbf4c31e1d\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"e3949520b02797b5\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"0c74f87b02cff97e\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"c7b84d4e0c6c0771\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"a1a12c9415f1fa1b\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"c11b4af5730a0989\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"724fdf1e4644f99e\",\"/knowledge-medium/src/registerServiceWorker.js\":\"5e7700070ec0aaaa\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"e13181a6198eea2c\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"b18713138efb383f\",\"/knowledge-medium/src/services/authStorage.js\":\"40c0fb79677c4530\",\"/knowledge-medium/src/services/powersync.js\":\"3370c174f8ad5ae4\",\"/knowledge-medium/src/services/supabase.js\":\"646829893bf88dde\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"960202029ac3dbd9\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"073a4a77c0bd3127\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"7375e67dc35f11b1\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"582b52ea07c9969c\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"8c7ff708f8fba367\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"3b17a9e26f1c83c5\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"8b6ab76cc35cb3ca\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"b153227e3bc81ad0\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"2f097b1049448f60\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"6eb571e645e9f9ea\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"c6fc010dded462ef\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"2558ba4df674e3db\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"bf7b05583013b58e\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"fcb432f69d205085\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"5db72e84499f924a\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"bc3fa3d375f976f3\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"0c2223c9238cacf9\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"da98465b7c13c522\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"370e37d16563c63c\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"a2b6419e3c1cfb7b\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"ea58b75c4c76314c\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"d1ea1f2503b4a169\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"ebaf306fd643a57d\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"f92ea2d0352c641c\",\"/knowledge-medium/src/shortcuts/types.js\":\"fc8f6b89c2757596\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"0c41c3bb79bf924a\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"229d51ba8ec472d3\",\"/knowledge-medium/src/shortcuts/utils.js\":\"3c0d18b4427fd958\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"adfb52b67569a775\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"9d8c2edded61e40c\",\"/knowledge-medium/src/sync/byteTransform.js\":\"0ec310a16d70f159\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"205ebbffc09ddd89\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"5fb98c9a20aaaec2\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"8ca5aafda5161cd4\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"74f51d21c973f9c1\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"417943b285cd74cf\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"907f3d68aa509350\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"56c8ba6e8ddd8360\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"8020a281dc29d651\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"64d8a2193c17718d\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"7fbf5cf2f9298339\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"39aee421b16633ca\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"1a8273c3ac5239fe\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"d44be8ce08e7ad7d\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"7c490f45796b470a\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"190e80638e5d3b2c\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"d3eb2b8756f476be\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"c5d3b698e6d826c6\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"7b00429794efa19b\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"a599d4cf12196dd1\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"87440ec3247b455a\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"3c7739d38e09e28d\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"c50d06d9719f0cc0\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"7446ef929b76632c\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"9e11172feddb3f1c\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"e6a63e793521647d\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"ade338ed47b359b6\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"b741c6a1cfb8651a\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"171275cb58fb32a0\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"0320b5ad671679bc\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"689c03fe68e6d974\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"fa233507ea2a1711\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"6534138ad4b9fb8a\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"459585c3fc4d1a14\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"81e7ffe1247667de\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"4c0f9a387b90fa6f\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"13d6d7fd4705de57\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"7640985607ca017c\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"ef8b40ab33310c44\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"3d97f8f42f810396\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"007d8aa20438e553\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"e4d3ab7413a1c17a\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"f96d182d77239809\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"0fc29c7981e72750\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"dd7cd40ade69b38a\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"87d78b74dd054d59\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"289e966e69a439a6\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"cd497898cf74efdc\",\"/knowledge-medium/src/sync/transform.js\":\"98fd7ad41c69bc52\",\"/knowledge-medium/src/themeBootDefaults.js\":\"db73d2c9ad51856b\",\"/knowledge-medium/src/types.js\":\"5ddb119490992a13\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"4bdf03772cecbae0\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"6c599e01bcc2092c\",\"/knowledge-medium/src/utils/array.js\":\"d1e9a902b69fbd9f\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"eda3c12530346d0e\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"a5012c828849c57c\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"663a2bfd28db07d1\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"7816ae5f748b634d\",\"/knowledge-medium/src/utils/callbackSet.js\":\"0139de88d2ecb9f9\",\"/knowledge-medium/src/utils/clientId.js\":\"effcabdf1d6dc156\",\"/knowledge-medium/src/utils/codemirror.js\":\"605c805767688006\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"e5aca55f3353764a\",\"/knowledge-medium/src/utils/copy.js\":\"a32e0288d810e055\",\"/knowledge-medium/src/utils/crc32.js\":\"ba32607809896948\",\"/knowledge-medium/src/utils/dailyPage.js\":\"749d09588aedd528\",\"/knowledge-medium/src/utils/dbForensics.js\":\"0cc078471583be31\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"8349833a638d3b36\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"22e4287e4f1ff18a\",\"/knowledge-medium/src/utils/dialogs.js\":\"d62c0e7395fdab54\",\"/knowledge-medium/src/utils/dom.js\":\"a25ea538b3c55305\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"60d39741e000a99e\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"0252d6b961e46c94\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"e37e003f6f8bc39a\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"22101c88506d3695\",\"/knowledge-medium/src/utils/flipSlide.js\":\"472f5809aeaf2339\",\"/knowledge-medium/src/utils/fnv1a.js\":\"2e1c1889ddcbd472\",\"/knowledge-medium/src/utils/formatBytes.js\":\"74e9174fd68cf9c2\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"48639e9cdb36ae5c\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"a51c86a9500b9b3b\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"997ed05e28a27601\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"5542f695a843d74c\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"7ed4ccd0c1272999\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"e8448904b3af365f\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"dcb69a0539593666\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"d20943d0f734d5ee\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"ac2be04b3fe4e51a\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"6262ebf401fcbfd9\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"971cfdf2d374ef7b\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"bed9eb79781727c0\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"8db7ad10cfe4616c\",\"/knowledge-medium/src/utils/markdownParser.js\":\"f686ba588965ca52\",\"/knowledge-medium/src/utils/memoize.js\":\"a2e8f46d3102bb40\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"50ce7cae59318c9c\",\"/knowledge-medium/src/utils/nameList.js\":\"1f37cb97644d3bb2\",\"/knowledge-medium/src/utils/navigation.js\":\"7f7453a72540e004\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"f52e6ca3655d6fa7\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"dac2e3c35d86c678\",\"/knowledge-medium/src/utils/panelClearance.js\":\"eb3fd0cbec018094\",\"/knowledge-medium/src/utils/panelHistory.js\":\"390ce23d2a314ddf\",\"/knowledge-medium/src/utils/panelLanes.js\":\"6a560315ac2ddb14\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"cd119f43cb3bc081\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"04701dbd157164b2\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"0584212e6cc86a0d\",\"/knowledge-medium/src/utils/platform.js\":\"32c5d38d607f5f02\",\"/knowledge-medium/src/utils/pluralize.js\":\"84e030225a28e74a\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"8f2d3ec7f1b892c0\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"114f48b34427de33\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"a8c5a6ee5bf4d20f\",\"/knowledge-medium/src/utils/react.js\":\"9eaf4e359d92fd1d\",\"/knowledge-medium/src/utils/relativeDate.js\":\"ba75897c8e8cf452\",\"/knowledge-medium/src/utils/relativeTime.js\":\"05c7c52b47627b39\",\"/knowledge-medium/src/utils/renderScope.js\":\"e8df8c1829dcc7c5\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"62f4466772aa4700\",\"/knowledge-medium/src/utils/routing.js\":\"163612b02d70dfff\",\"/knowledge-medium/src/utils/safeMode.js\":\"aa64d36f76a9552e\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"2c4b73df8b95a532\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"dcca33dcd4e42331\",\"/knowledge-medium/src/utils/selection.js\":\"814e9541581f9980\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"68a61036489b886a\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"265ed28cf512a2aa\",\"/knowledge-medium/src/utils/state.js\":\"6e2787d7555b734b\",\"/knowledge-medium/src/utils/string.js\":\"69e0c07ab63737da\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"28ad0275b0b3074b\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"81af67aafae0e228\",\"/knowledge-medium/src/utils/toast.js\":\"6228b72e50d60e53\",\"/knowledge-medium/src/utils/toggleStore.js\":\"482702f75ed158d6\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"fc66426d163008a0\",\"/knowledge-medium/src/utils/userActivity.js\":\"bc10d884feb8f4ee\",\"/knowledge-medium/src/utils/viewTransition.js\":\"e1a89a9bf08a746a\",\"/knowledge-medium/src/utils/viewport.js\":\"07614938fcd7cfcf\",\"/knowledge-medium/src/utils/webLock.js\":\"4f1dd50e42a313ad\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"163839dc1599a759\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"a110330088cd1727\",\"/knowledge-medium/src/utils/zipArchive.js\":\"14e023968c098a8d\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"454b687dc455c621\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"275e652903f29db1\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"dc77ab29ef8068e3\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"f5ccb39f380f25d3\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"d3ea074fad79b002\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"11e99ca4c21db86a\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"6b2d97d48e59604b\",\"/knowledge-medium/src/vendor/react-dom.js\":\"053976eba92acd43\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"b424e4f7fabc8df9\",\"/knowledge-medium/src/vendor/react.js\":\"9740151d06195323\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

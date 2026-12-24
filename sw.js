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
		buildId: "13d88b588a46-b46cc986",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"dacc4cf284aa7c11\",\"/knowledge-medium/index.html\":\"dacc4cf284aa7c11\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-Db97RVwo.js\":\"b5374601c7ae36b9\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"fb682aae4fafca50\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DHkoEsSJ.js\":\"38011718485c4584\",\"/knowledge-medium/chunks/FacadeVFS-BNAGiaxE.js\":\"2dc3261ea03f0c70\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DTow-YJe.js\":\"6ecd2d2ba81d25c2\",\"/knowledge-medium/chunks/MemoryVFS-D2oqO8g_.js\":\"2e7a0f7fa2b5aa2a\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-B5yprvGw.js\":\"03e41e30f46c88ef\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-TgA4VHk6.js\":\"80d2fe8c79d7e903\",\"/knowledge-medium/chunks/Preview-DWcdQEJp.js\":\"100d6dc0980d08f0\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-yoXSSApM.js\":\"402d89eb49fc479f\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-XxcolQHO.js\":\"de0bd62424fb6586\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-T0SDXnts.js\":\"fcdbff8f1209102f\",\"/knowledge-medium/chunks/freezeExtensionImports-1JHdjO2L.js\":\"1f99d6d48cf48d46\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-B3w0b_e8.js\":\"9e05ae0b4615477e\",\"/knowledge-medium/chunks/react-CEDI2Ci3.js\":\"4746ad3d4321cd00\",\"/knowledge-medium/chunks/react-D7gooGTZ.js\":\"cb15d9c5731daa13\",\"/knowledge-medium/chunks/react-D84mPniJ.js\":\"e609846459150ece\",\"/knowledge-medium/chunks/react-DjdcrQWG.js\":\"2767a2885ae9e6c1\",\"/knowledge-medium/chunks/react-VdM-sNIC.js\":\"a9aeba6219046f5d\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-fdzW1CTo.js\":\"2754ba9eabe9c647\",\"/knowledge-medium/chunks/react-dom-server.browser.production-HFbYi805.js\":\"4970ce583455e113\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CgQ-sebC.js\":\"d17c00358b231888\",\"/knowledge-medium/chunks/react-ixnrINDd.js\":\"a01128755b64bd2c\",\"/knowledge-medium/chunks/react-mSwsmK05.js\":\"3a4d249064288c74\",\"/knowledge-medium/chunks/server.browser-B1yOoG8I.js\":\"72d937d3e83f2ae8\",\"/knowledge-medium/chunks/textarea-CKgRaU3c.js\":\"43b6f761546f04f5\",\"/knowledge-medium/chunks/ui-DFsFC2Da.js\":\"eee9aa12959cdac5\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"2da39571da635468\",\"/knowledge-medium/src/appUpdate.js\":\"128d99c1318d203f\",\"/knowledge-medium/src/appVersion.js\":\"771b305b847d0223\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"37ac6510e98200dd\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"aa738ac339f537f6\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"d973cce03ebcde80\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"7b134dcc830735f8\",\"/knowledge-medium/src/components/BlockComponent.js\":\"b3fcba808618f88c\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"033958edf2a2e2be\",\"/knowledge-medium/src/components/BlockEditor.js\":\"c944ce4cf692a423\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"fad8474ea3fa083f\",\"/knowledge-medium/src/components/BlockProperties.js\":\"131e731dc04f9520\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"60fc56e4c1066bcf\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"80f58a8c88f79427\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"87cc59eff31273f1\",\"/knowledge-medium/src/components/DividerHandle.js\":\"d2f135da6c4274c2\",\"/knowledge-medium/src/components/DraftEditor.js\":\"f3869fbd92ba005d\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"356932f5cd85d7d0\",\"/knowledge-medium/src/components/GutterPill.js\":\"2646e0806cd5d71b\",\"/knowledge-medium/src/components/Header.js\":\"49a48eb41784d31c\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"ecdca12eaad3628f\",\"/knowledge-medium/src/components/Login.js\":\"d95854d5d1c6ecc3\",\"/knowledge-medium/src/components/SourceReview.js\":\"5fb103c7a400e083\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"184a9e05c677c392\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"66e1e7d05ee95790\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"3a335a8310561201\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"42c7aeb87f159901\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"240814847e0404e1\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"f70ec22ea5c665e9\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"e6cf71ea4752a617\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"6600a8f710a0a871\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"5401b9679fdde4e7\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"0634f025a701b6c7\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"6adb58408378edd8\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"966e938dd0ba8ed8\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"8aa05f87b8451ea5\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"d600e214c4d5a8f7\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"bc9348be0a2013fa\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"5cc6d0cce6d9788f\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"8ba2b289dd1068d7\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"759a094936023d86\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"6df9609c3640459c\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"81bb9312fcd24f97\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"757e2d3392eb43a3\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"771aadcd8ff2a11a\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"9458c58657be3a20\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"3a18a4c7daeb5c97\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"bbbad8c2c35aa1a8\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"59182da5c2af3eef\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"f309546489cc534d\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"ae66e2f57c04723c\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"08c5eae491e9e725\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"34346fdda48b8982\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"bdab9078dcbfbe65\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"3f07de68c6690da5\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"720e00acaae04941\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"854f7f1b6cc1cf94\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"ee47bd4cd9bc63bf\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"c7a8ad97c9a3eb37\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"35dfcada91b9b01e\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"b0339b840b1c1ebd\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"2c32f25e1b2f2787\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"5fed27f0491d97f5\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"8af71c41a76123ba\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"7e40416808fc847f\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"e1ff85c89f53c7ce\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"62f6a6bce5b57e5c\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"940d3660d0be8253\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"fdc4717692cb59b1\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"4a05be5ccfb8db0d\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"43c4c46bad9d6053\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"2a5e7412c749f7b9\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"4f2eed02bd57a2ad\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"3a156f126c12422f\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"c9715e2a7ee565be\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"1c97ed419fa6b108\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"5b74b7fe1d09d400\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"d1c7c2a0573c7229\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"7a8f7c6ac182251a\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"569d68ea8ce79800\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"9a937b6ff89c4218\",\"/knowledge-medium/src/components/ui/button.js\":\"58f5ed944298eb4a\",\"/knowledge-medium/src/components/ui/card.js\":\"c83d4f03873129bf\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"b79eeb1a3fc8e5dd\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"cdff4325afbe832e\",\"/knowledge-medium/src/components/ui/command.js\":\"796e464df20cb5c3\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"189654f4840e1f80\",\"/knowledge-medium/src/components/ui/dialog.js\":\"01616d0cfc33ad7b\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"76b21259aa76c340\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"9b5c3a6a208378b0\",\"/knowledge-medium/src/components/ui/index.js\":\"d1a773d5805a1379\",\"/knowledge-medium/src/components/ui/input.js\":\"0358245b14e26741\",\"/knowledge-medium/src/components/ui/kbd.js\":\"5361bd95d18eecb8\",\"/knowledge-medium/src/components/ui/label.js\":\"0044000a79cda8a2\",\"/knowledge-medium/src/components/ui/textarea.js\":\"88f0d9ac442900b1\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"e70e909e7c971ac6\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"30fac74b6a6d716f\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"3c79cd56e59b42dd\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"839d05089b75dab1\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"2283f5f9b317f596\",\"/knowledge-medium/src/components/util/error.js\":\"6ebab161aae5547a\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"ab77d5c9fcd76fd7\",\"/knowledge-medium/src/components/util/suspense.js\":\"3df3e87c5d7c540c\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"000bbc3db97caab7\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"b601c8521b72e0bf\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"c21852e47e4277bf\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"caaab5b338f948d1\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"7f4d4089dc0ee002\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"94d2a9c4b0ea1f39\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"4aa3251d1955543c\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"b1eb080c0eacf8f4\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"869e155e6b3d457d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"da3b65efe5e113bb\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"5fbc0396339b7116\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"8386d756e2547b6e\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"478dbfeac9faad6c\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"c2cac4244330be71\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"ca36db0c2d740303\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"50383e01544a0d82\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"8a024102dc460813\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"3ae36a67015f87f8\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"93b090980cea4d8c\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"20c13a67ec25225e\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"0e62ff2f48fa03b0\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"873175eafa8c63a6\",\"/knowledge-medium/src/context/block.js\":\"d992fc7e5128e893\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"8d6cd9bc7340d1bb\",\"/knowledge-medium/src/context/panelControls.js\":\"33154357424da9fa\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"4df7ccf7ac90cd8b\",\"/knowledge-medium/src/context/repo.js\":\"d97101781b0f7759\",\"/knowledge-medium/src/data/aliasClaim.js\":\"c6ed68538d453b09\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"f410655b9f89743b\",\"/knowledge-medium/src/data/api/blockData.js\":\"9f27a56701d8ed1d\",\"/knowledge-medium/src/data/api/blockType.js\":\"4dd37bad0213c231\",\"/knowledge-medium/src/data/api/changeScope.js\":\"8ceccd9055a9bb72\",\"/knowledge-medium/src/data/api/codecs.js\":\"7863225c39fbc62c\",\"/knowledge-medium/src/data/api/derivedData.js\":\"1ccda1e73128ffad\",\"/knowledge-medium/src/data/api/errors.js\":\"270f82186c396704\",\"/knowledge-medium/src/data/api/events.js\":\"06018c16af31971c\",\"/knowledge-medium/src/data/api/handle.js\":\"e845c6565d37998e\",\"/knowledge-medium/src/data/api/index.js\":\"31d46a4d5a153f38\",\"/knowledge-medium/src/data/api/mutator.js\":\"0825f1c1381a061c\",\"/knowledge-medium/src/data/api/processor.js\":\"9ba1724de2c0033c\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"5b8450146329d569\",\"/knowledge-medium/src/data/api/query.js\":\"a9a14e157f7cf375\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"cd59cc2745cef8bc\",\"/knowledge-medium/src/data/api/schema.js\":\"e845c6565d37998e\",\"/knowledge-medium/src/data/api/tx.js\":\"e845c6565d37998e\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"ef53cb66deae0f06\",\"/knowledge-medium/src/data/api/user.js\":\"b8c6cd2ffd65d2db\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"8b703c49cccf3502\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"77be7b9cac9282fc\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"d7acbdaef5c338e0\",\"/knowledge-medium/src/data/block.js\":\"64a5dd644d155464\",\"/knowledge-medium/src/data/blockCache.js\":\"452c7d4078765d1b\",\"/knowledge-medium/src/data/blockId.js\":\"e67a9ba2f918323d\",\"/knowledge-medium/src/data/blockLiveness.js\":\"e944e16deca2c0d2\",\"/knowledge-medium/src/data/blockMerge.js\":\"c11911ababa02cbd\",\"/knowledge-medium/src/data/blockSchema.js\":\"915acbe6b4660f77\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"ad995e150da3d877\",\"/knowledge-medium/src/data/blockTypes.js\":\"9faed92fa9a47207\",\"/knowledge-medium/src/data/childrenView.js\":\"dc686c5de88af0f6\",\"/knowledge-medium/src/data/clientContext.js\":\"2384d7fd98cd1085\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"430d188650ed899c\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"459760f6c77150e0\",\"/knowledge-medium/src/data/derivedIds.js\":\"60451d6580b0fc12\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"fd24527220e594d4\",\"/knowledge-medium/src/data/facetBridge.js\":\"5628c5c74a081d59\",\"/knowledge-medium/src/data/facets.js\":\"6c22e710b1cbdf9d\",\"/knowledge-medium/src/data/globalState.js\":\"47c166b8ccf84281\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"3e9e3a3a93b70cb7\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"e2a7339a478b1a40\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"d88bd55c9bc58bb4\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"c659cadcb6a95f6c\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"81c4e46861e10261\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"c7496a39ba2e7c56\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"933daffa27b07da8\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"ec186de854af4c09\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"a683b2f320eceffe\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"825b4d126cd056a7\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"1eaef20f865d6490\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"6bf141e1c68e0df1\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"6325e81130945eca\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"029d0d30e5f3624c\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"c036f8ea617f255d\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"351bf8d98de0ccaf\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"0dd80115343139ce\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"05da09aec4b459fd\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"46c47aed182b0bea\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"75cb419e76eaf2be\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"72256a55c975953c\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"4d77631cdf21ce55\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"19e656c0abe0f980\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"f3501f6f9cb0e76a\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"a2a9e89baeb59f94\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"50981eb494faae17\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"d85197416181d9bc\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"d35671aff67dce08\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"1f0737aa3c8b6ea7\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"4bba6b02a1387f43\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"9b4b98d75348e06c\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"aee2e4ab3517ef9f\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"715013b18938f5b6\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"cc750dce858e5f6e\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"052c61dcbc3fd9a9\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"930a23509cd68deb\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"854125c53e497b4b\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"a40956d58e24343a\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"7ebf213b59b40582\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"3ee1bf9fed4bbc4e\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"3d842facb77cdbba\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"9169ef547a9f84bc\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"f64e4ae7ac7bd0be\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"4ec9c6b46773c2b1\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"4d6f11b783449e27\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"39182ac207423ab6\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"de8e5c41ee23deee\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"f8649f4ee2962797\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"6192ec25e602baa2\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"edf24a8c1061dd1e\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"4574611692057778\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"3663ba642a524a9c\",\"/knowledge-medium/src/data/invalidation.js\":\"3b7c732643aab6a2\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"1ed333a4cc344c3d\",\"/knowledge-medium/src/data/kernelPage.js\":\"6049006f9df71104\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"97aec35b6af7df80\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"a001f8b647b38533\",\"/knowledge-medium/src/data/localDbStorage.js\":\"c60b7fd8fecbb291\",\"/knowledge-medium/src/data/localDbVfs.js\":\"3c04a0c69eece5dc\",\"/knowledge-medium/src/data/localSchema.js\":\"577c26f2d0d2f866\",\"/knowledge-medium/src/data/maintenance.js\":\"4e9cf6f0fd703ce2\",\"/knowledge-medium/src/data/mergeProperties.js\":\"f649d6343122c6e0\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"4476249da9f80359\",\"/knowledge-medium/src/data/migrationsPage.js\":\"83f06a617bc7a063\",\"/knowledge-medium/src/data/mutators.js\":\"c3ee2084fe240de6\",\"/knowledge-medium/src/data/openEditorState.js\":\"d59276376e29c3e2\",\"/knowledge-medium/src/data/orderKey.js\":\"9538f62db387d57e\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"d0648d1a1046bcde\",\"/knowledge-medium/src/data/outlineSurface.js\":\"48b528d76ad6fd46\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"d64c7a328d885213\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"9cae4c009589139b\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"94df61554b305119\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"668b6240eab70a83\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"a54c18102f323805\",\"/knowledge-medium/src/data/properties.js\":\"a60364804bc2d12c\",\"/knowledge-medium/src/data/propertiesPage.js\":\"d23b97d5f4dad55c\",\"/knowledge-medium/src/data/propertyChildren.js\":\"0960c546b6fcb998\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"6ec73a0aef3bc649\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"78794bcd2067694e\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"2227b76608340e03\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"c5f6ab0363579492\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"626ab6424b47fc0c\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"7f740614d325387a\",\"/knowledge-medium/src/data/propertySeeds.js\":\"4925ce7c778629b1\",\"/knowledge-medium/src/data/recentsPage.js\":\"0a5c236fb3a5da7f\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"663dd7ff2193d4ff\",\"/knowledge-medium/src/data/referenceBlock.js\":\"0f9453fd1c3bbcc5\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"5451d428f5e35b43\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"a3b2754a67931e42\",\"/knowledge-medium/src/data/repo.js\":\"8721bed2979fc91d\",\"/knowledge-medium/src/data/repoProvider.js\":\"570e108de3c05760\",\"/knowledge-medium/src/data/rowProperty.js\":\"6a7a1e8834f85e4e\",\"/knowledge-medium/src/data/searchFilter.js\":\"d7620346b37c97f4\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"a8b99daba52a543d\",\"/knowledge-medium/src/data/stateBlocks.js\":\"781d1d1baf2e904f\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"a80e8e2bc96639b3\",\"/knowledge-medium/src/data/structuralInsert.js\":\"0b87b66658a00acc\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"b55954e3ba8a4c66\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"2fb77234e03de64f\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"b6905c6ace461fae\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"8ab9a5097b5f0d32\",\"/knowledge-medium/src/data/targets.js\":\"6ea7a878a6d7be2a\",\"/knowledge-medium/src/data/typeColors.js\":\"55a91dca2c66e0c6\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"883b08237b246840\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"478a3d3b384fa0eb\",\"/knowledge-medium/src/data/typeExtraction.js\":\"10d2f5528dd234e1\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"8ae8aa1d47a85789\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"21fdeaa2d09cfc0f\",\"/knowledge-medium/src/data/typeSeeds.js\":\"728078e9a337b948\",\"/knowledge-medium/src/data/typeTagger.js\":\"f89e290107531511\",\"/knowledge-medium/src/data/typedRecords.js\":\"fe01f7e3ea538b5b\",\"/knowledge-medium/src/data/typesPage.js\":\"d2ac28ba86edd1f3\",\"/knowledge-medium/src/data/userPrefs.js\":\"3cf2829b94b6e900\",\"/knowledge-medium/src/data/userSchemasService.js\":\"21d4f95effad1647\",\"/knowledge-medium/src/data/userTypesService.js\":\"d42cf470bef2bbe6\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"8f1dc2a28b63ec7e\",\"/knowledge-medium/src/data/visibleChildren.js\":\"5f175db85b760598\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"db65f3df597f612e\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"f7e97c325f30e4e2\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"e2be7618057b91af\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"1f0127a8e39c2534\",\"/knowledge-medium/src/data/workspaces.js\":\"9d9ba3b647b12864\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"fe31071022187145\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"1151c26b10aeb5b9\",\"/knowledge-medium/src/editor/atTrigger.js\":\"43fa5ab04a80bdf3\",\"/knowledge-medium/src/editor/autocomplete.js\":\"58444eb0f50519ad\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"248ac9d1282dc9b6\",\"/knowledge-medium/src/editor/contentFlush.js\":\"886a232bc13c9f96\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"f626033a8f4d46dc\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"ead86a0126de44d7\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"c2899f8e3a746526\",\"/knowledge-medium/src/editor/insertImage.js\":\"7a4090f0278dcd33\",\"/knowledge-medium/src/editor/openReference.js\":\"21f88e2da1706aa9\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"1a1e8e4af71d182d\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"ed9ee6838392fee7\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"e6e8098f0294eec2\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"15e07ad238984ac6\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"aa9ce958bf701f76\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"6e82a4425ff16022\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"66a51c47963a7bbc\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"ffd31f7dca846c03\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"2885bb463a5c0172\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"2b2842c6e2fca413\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"aa04212e5dd60729\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"9ca0f5965ea61675\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"6336ee333edaa95b\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"c1baa6b73c882f4a\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"b79d3fdeba53dc44\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"dc192aea5c08712d\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"f18c1e4687ed199f\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"e677ba0db497bdfb\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"c0b9df093220f4d0\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"057e3abeecd580f5\",\"/knowledge-medium/src/extensions/core.js\":\"f3508172e9766860\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"78682ccdf65b9f58\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"36a42dcbe7f908d2\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"23c0aba9aca26b9a\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"96c4a44d2fb61201\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"76e80fd80a60fef8\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"a034f02cb2a1bdf0\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"96b2d2f38a7e1268\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"cb385fa51a76a8c5\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"7462fbe0115dc970\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"39035f46e43fecba\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"7f5ff3e7e6d7f5ad\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"4f276c394e4c5ba0\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"74cd86adce34b443\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"4f0c7952fa93940e\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"2a8b2812e6f4ad47\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"fe3f023d3b2cf07f\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"d6aadffbb6d5e7be\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"5c8878150a60a46c\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"bdc910dc03357195\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"ef5a9ce36011fa1e\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"e43c6c7d5715fbb9\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"5b857616a715623f\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"969254967cf9cbcf\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"86697b63c3479410\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"b8d9efe7626ceaa8\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"ab5965fa7dfb8872\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"33277ad931fa37b5\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"a7d1cab1971ccec4\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"9c946ed3c3e39059\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"7348f5f01b69b19a\",\"/knowledge-medium/src/facets/facet.js\":\"adc0e7360939917d\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"9429ff894f832955\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"adf1babf3ef5ebf9\",\"/knowledge-medium/src/facets/togglable.js\":\"5b37d92ae5f4f360\",\"/knowledge-medium/src/facets/variantFacet.js\":\"d58b028fe2b76864\",\"/knowledge-medium/src/facets/verbFacet.js\":\"e2922213bc2aef7c\",\"/knowledge-medium/src/hooks/block.js\":\"51c85cda854039f7\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"580f6f17020bf35d\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"21f9202ef0cdcb02\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"4fdb38f17b278833\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"69456125e2a5a1b2\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"9f1a18c0710058df\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"926cbc8ec2a3e659\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"2cd5441ef84f6ffc\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"66c9fce5f92c229d\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"286e868f2a72dd31\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"08679c56a8dfb509\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"534e8ad8ef393f0f\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"62ddf9c0a83edc24\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"f18b311dc4b121cf\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"1c1512ab3f5ed846\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"fefa4109266fc597\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"b489d5937f916260\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"7bb3414e58258244\",\"/knowledge-medium/src/lib/utils.js\":\"631711f847500399\",\"/knowledge-medium/src/main.js\":\"192e2692f3c0eb53\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"d865289dbdd152c6\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"aebb35ca2601476b\",\"/knowledge-medium/src/markdown/context.js\":\"59ca1ae57adec498\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"5ad1ea308f926787\",\"/knowledge-medium/src/markdown/extensions.js\":\"b8ffc487392df362\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"3d97513bc56121a6\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"6ac313373c8720fd\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"c00e1396ea72db92\",\"/knowledge-medium/src/minimal-editor.js\":\"fdb45a8a64f4dbe6\",\"/knowledge-medium/src/paste/armedCut.js\":\"3a4d9181e4e349b4\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"0456ca36bbba546c\",\"/knowledge-medium/src/paste/clipboard.js\":\"b4603a9be790fbf6\",\"/knowledge-medium/src/paste/decision.js\":\"8e640d75db539e1c\",\"/knowledge-medium/src/paste/operations.js\":\"85d8156ec72469c3\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"6faebfb8fbc6fde7\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"2fe125ed0ca52a60\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"c93acf11d0202e68\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"1b3a7a4eb4e43f3f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"c3e4d5ce52f75ac7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"f8c03a0beb2cd246\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"5b548099ec91d6be\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9946cff8d3960d13\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"c4caae96f5e0ee42\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"96c8745ea432678c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"284a2b8954ed4005\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"1b3c824014f09414\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"0146a7a240f37d8d\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"d67e4def0109ff34\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"88fd9a27aaa3bc0e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"3ffd89e3411b8371\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"2630d95006d55e33\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"b66ce6f81197b2b2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"6a0c38854bbffaf8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"7b5b281cd13b9dad\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"0b418bf200f10478\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"eb5c5cb8f99cd95b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"c007ed743a081ad6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"1881d4e513c8597c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"eab648ad96639c4f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"3545a30116fa2baf\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"0a16d079ef12f939\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"6fe24ebdbb8d2834\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"4f6f3cc7ec9182dd\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"66a616ad7c315f5a\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"c1f383f90268485a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"d5fb828067c18085\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"2c355a1a8d54471f\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"38cda732073f1980\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"431bdc196bf081d2\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"ea8d321781685ad6\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"be996e0823ac41fe\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"a4a91c6b27ac0a03\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"6d649c10edc55fb7\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"64558e1de175001e\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"69fa50e3432dac32\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"90a4f2ed4523b7bc\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"04e751c1075db48b\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"96246faa52c5b47e\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"140477e79960a0c4\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"8058abdbb110b0a7\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"78497c4ee9e90df5\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"1f1c8c0e662a469b\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"8f25b379574b0dfd\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"528af7358cdbc231\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"39ad562c652a936c\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"e42758aa1fb06c7c\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"6127269b7ce06f1e\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"2729af09f16238d6\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"2a85b73ba557c945\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"62f9ab3f68a2ab1f\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"a3d2990be4d09796\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"7e7bc09e6c63a9aa\",\"/knowledge-medium/src/plugins/alias/index.js\":\"429c9e9cc9a55dc9\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"1b9c5abac30ec60e\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"f8d005c77aa43199\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"eda5300b61a8fbbd\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"5bc28f8245e05849\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"073a350abd552ed9\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"5ad351f333153f78\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"c561eb9c145113e9\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"c6ea87b24782068e\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"6ab9572d702eb60a\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"752cf5d912a4d67d\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"6bf0553a1ff2785e\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"5a33851bbf77eb66\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"728fec6fc982991e\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"d82c9d30b2c3142c\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"5244dacd3b194774\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"e6996b8e0d978413\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"ae174e76fecbdbd7\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"77d6f456a2c4a6b0\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"ce43251cccf0b193\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"b8682ca49e720abe\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"21fb7f7a71891930\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"1b7f674587a6a548\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"456ad25f2d02fadd\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"662ff546c988fdc7\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"db8e5df73dcdb659\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"547b4ea18587c5a7\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"7d01db72449914db\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"a1991c2d5a25ff4b\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"c3eaf562021dbd70\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"a6adab4c26258144\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"a651072f333c538e\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"3f271aae0970bb48\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"d71aaa94a1fe8125\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"bc5665ee383bc38c\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"7161c1ac7486656f\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"fe38667830049f22\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"36908305f642e0bb\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"667342e3a55c7fac\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"ff7a34581875ed33\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"5551f25aad08efa2\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"2b0c08f6eaed95a3\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"56d359b90767bf84\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"3088086281074099\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"ea349d2e5c61ca0e\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"e6d79fb540a7af4e\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"aab90a19f3805041\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"5f0e9e3009afc6c5\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"4cec1313c4af5dfb\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"a1ebe1d3656b1381\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"40165b08195bf1b5\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"100a0152fd309013\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"18c0a5462d139618\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"9be84d697f835072\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"190c6035977998d6\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"60fdf632a33a19ef\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"3b4544cf4a514310\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"c9802c1f3b8cfeb8\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"263d2d9cbb277ed7\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"be5caba3f14627a9\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"70f6e69cd9507b4f\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"8071d34019cb335d\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"7e8e9d1d808ea61d\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"bc97b658d201ab08\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"00525a5915e7f174\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"eee5646992ed888b\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"b00ecb3272b9dd91\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"c87392ac2d7d149d\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"be61ab2550eb48c4\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"be481829b363df82\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"1f628f59c8ffb477\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"ed8ee261575ef180\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"d0ca86d378f75882\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"efd485923398a8ae\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"e24657faa958340e\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"aecd3fcb93ebe9ce\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"0eee5b69cc0a829f\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"4515ceeca1df445c\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"bc5d59e1c5a54219\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"336f5c46c001bd9c\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"1f1fbeac53d74837\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"918ca4f86369f0bd\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"37146a58e09a8c53\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"e118528aba64d25a\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"bd0f4ee160d86c4f\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"94e2f99199b33c68\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"bc237c9a5a2976d0\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"65eb06fc5c37997c\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"32af8302896ede4a\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"2cde4a4e39942f98\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"aa886a7197579673\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"97dda0087505acc0\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"2f99c36de0c41de4\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"3e5d442a28c2bb34\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"483e02c47e3b10e1\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"26abfee4f7af8400\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"585d7e337bf6700a\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"53504a3966de89ab\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"b360e513fe666c12\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"dc05d9f1c18c3a64\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"e270c5fcfbe50605\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"fab83627c09f94c1\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"363c5b17afd3900e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"0ed37538f7ca4589\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"a4b45f9874fddc48\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"9c3755cab6e9c529\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"7d33258a18136b1b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"7e1171c4bcceea07\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"8ce65324fd12e037\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"da52ad4f95f2dc04\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"ddc33af1af4dd75e\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"910dad7e88eda0f5\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"4cf401ff01448259\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"3cd3093c8b5f7086\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"7bc5fbbb330653f4\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"3608f631aa548123\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"ba703c0c72939f7a\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"924ac499c442795c\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"6974a78b4e8bdb62\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"eb1c167608c02754\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"9cf5f96411869b6e\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"3e2fe5ed4cca5e74\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"09777afd5365a542\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"ec8ec17aa073617c\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"e03c438744f58008\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"fc501f13f5692b3d\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"4900340dbd71eda4\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"1c50c6a4eaadb8e9\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"1241ac5b186f1f56\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"19982c9f16e29e78\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"7de793dbf61f0610\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"27f91a2e1ca1b890\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"0697cc91b1c3ec06\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"a946084d92b52f2f\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"0e4be781dd4992b8\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"3b08a7b3f3c34050\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"72c31a03f6b9f2b3\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"eada1df38a08580e\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"2f2b8f0e2393434f\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"d4d70dd0267f4d2b\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"7aecc7b3ef82d414\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"0e6c7f63870e6db6\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"936f2a993ae3ff3b\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"1d74c1d693087aca\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"59749d3a5c143a3d\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"c12aaa34f5acb4ce\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"84dc155712ed8dfa\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"140916ce01639154\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"621301dcacd67c07\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"9da3ca9e684df58f\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"f53d61867299ef15\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"6b290faa17a55363\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"4d9f63fda67deeb4\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"fe738c0498428643\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"a8cad15d0e4fa01b\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"657c7ffc0cba5240\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"631da3742f22b502\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"c84372b9deecc1f0\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"a6e408569bb27502\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"37bd59f6b4eebd4d\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"5df78f1bc7f23230\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"f61fddf890811ee7\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"3d86f8a4947903c8\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"4f05e32ea23db3bf\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"c0b8e945824cd0e3\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"3788ee25231af3cc\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"52297a01809eecc7\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"711616ed9fc47076\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"72adf5230e183179\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"4570fbdf963fa785\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"f2c7c3ba0e53fdb4\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"95aabed695c2189d\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"47972394950dd0da\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"bd44072ef0fd5cd1\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"313a371080cfdceb\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"8b9c147551c4aa70\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"fe509b42b7d9cab8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"e2066cf3fad17eeb\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"1538a71fb8a731aa\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"b8ff67492055fd1a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"9d051ed3a56d2873\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"22900bdc079c5923\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"177f601c610fe991\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"0fb93f74dc78a07a\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"669aa0cd1dd4354d\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"43aa75e1a27e5bea\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"e2525a61cecf0af5\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"10bfbad6ffc09e0d\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"86c2be5c401abe72\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"0797002b754f7c79\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"60866d42d8d5bf04\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"375755f198377545\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"04d5140b2d7ed668\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"d935f0af8ac6be8c\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"b247d82ed8a2156e\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"dbe17f107669d557\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"79f24a0169265015\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"55bd67f8463e809d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"f6c02a46922079ec\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"6a691a9bdac5353c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"fbbcc8479ae992d1\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"fb8ea697ed506062\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"b71d8ccc8fda40f9\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"7a19c3b1d3c6b12d\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"339b99fcdcf2aea8\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"b3403d9ad31efe85\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"5d0a49a60bc053b0\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"fd1216fb7e41f1ad\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"333fe0428442cb54\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"e0355ada19e3d554\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"7e8b8067dd7fcee0\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"4028a79a8c5f46a5\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"85d3e4426bc9dcbd\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"c29a571c2a515622\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"9e895b08dc9c4ea9\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"d97ac04e6d668b34\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"253034dd7dd384bd\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"1aeb8c54fdcd81e5\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"b3d35ea07169ec09\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"584c28427c9b54de\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"0db8175190b286e9\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"68c9139034ddc51b\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"a02f20eab19f9a38\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"dee6caa5042d0896\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"080effedf7901b6b\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"c9167df3d20dabaa\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"ce2ce2b56151afd9\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"e694f46bb860b443\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"68d41afe716ee429\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"853af950a28c1d05\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"3ced2f9d6feeda01\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"5241d4f6b76c9107\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"f26f9f2e316983fe\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7522b03965f91a49\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"8602fb455fc87a9d\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"c28801fc17d85d46\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"36bf53fb8934cb29\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"45c91ca19c3be343\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"7c2de054cedb5d49\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"11a19ae401e2296e\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"09aa1385365e1394\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"debac4c1a5c004fa\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"f2f2f083f43cba91\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"a90656b2e37a9d02\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"cc21d5dcb137c321\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"2e964eec93a66108\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"661c56d3bbd62fef\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"4495f8e347e9dc9c\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"e6c7c07d9c32023c\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"5aba61136a2d9fa8\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"dd761c8db7b534b5\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"411c37d784b24362\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"d0032df71637160d\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"914814144d8d9741\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"9d71bb9e9f62eb52\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"ae85dde49deca032\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"4677a4dd259ba31b\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"2522bd05b8197715\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"8e6b770c7ac6a80a\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"a0294198d9170a56\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"e93948cc94a7b0eb\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"b79e27e5acb652c4\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"cfca8353e5ac3366\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7416979934f5ac29\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"69cc6df7208308c2\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"83a3db4e7e47c84d\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"891b7e5c70b517ef\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"07e60eb23c2173a1\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"b557ec7a66675d80\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"836882dfbfe1e0c8\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"6dd63512abfd8002\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"fb25b9f01fdc1df4\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"5929fd07234aace6\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"ac26a40c5f0c8366\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"c6a1f51c5d93289c\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"a223d849eac72da0\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"98047b838336bc22\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"563d2022d7c72847\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"ce0c2e0dc8e16612\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"18624c1c718b9135\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"81fe1f141644b21c\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"93875e920b1ef99e\",\"/knowledge-medium/src/plugins/geo/index.js\":\"a599b68336d02dc5\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"7d03437dd6422f40\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"a3d785bd7f79c7d3\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"e697b4e6f1826401\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"4d5ecd7b6865fda8\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"5af771a7e6470ca8\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"94df3e3a18b5cdf8\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"f42bd92f517b3628\",\"/knowledge-medium/src/plugins/geo/query.js\":\"c82d2d1f79715922\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"624240ee67a13db9\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"28bac164616f5d1b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"927a5c28d325cb63\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ce357a02ff666933\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"2e09dd261e6795cf\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"d3e5346ce63c0063\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"8baff267e277d050\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"3c47f438e9682741\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"04c7e52d793bf808\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"8a6c64ef6188a50c\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"29729daf7f0a1cc4\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"ba73031da8dd1340\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"c2b82bba7c708abb\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"8adf705b08a981b3\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"376b7459107056ed\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"786dce46a1f456b0\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"507fee67d0a01635\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"0436619ba3e2b48f\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"5bcdea444d8d62df\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"6910c177630a7a48\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"fbea71603a4f8059\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"4f6e81f4c4f68413\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"ccc5835694f03109\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"5c1ffaa7d60b867b\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"badcd571485fa1d5\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"a3707c6324b69d06\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"4d8db38b2c87f68b\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"713ea377c4f26a4a\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"a18a4c2ec5e2387e\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"ce44f35653274d86\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"4af9981926b0db10\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"0987b5f6f9622896\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"55fa22b09d2bf624\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"b24f4ff8e65301cc\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"474633c4ed98bdc5\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"889597fb60a00388\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"56a8d180a0580932\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"1d581713efab0275\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"f55f1c8e879d9503\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"f377e1ed38780117\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"1736bd174f37dba1\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"45c0822a530f4c47\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"d8f5a6b67750fcb8\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"0bfa4781548ca557\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"c1b77a3a3cd4147e\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"71e3cafde18427ef\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"6485211d64e59558\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"14409aa3f8f37d90\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"d2ac0a61ae6f911a\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"f3417c7298a0f0a3\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"614322dc6d90f645\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"79a769f1ed4bc664\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"f199a779db1311e6\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"b45e215a6871adbd\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"7371c63e57721efc\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"bf94a45926b6254b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"ff90c0c2568dfa13\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"f20590394eb33313\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"38550fb373abf224\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"9b0d7694a24aabeb\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"cee78c2cd1e893fc\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"10cf02ffaa720089\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"4fcbca7d8da0a26b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"4d2a4fd499c5b937\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c976187bc82e8859\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"eef0395e6a81089b\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"4168caafd840d724\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"40143425a6b2c3e1\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"b1b992020b2d53aa\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"fbaafda1b9eefea3\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"5967bad8796930e3\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"afea0a7db267a98b\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"b0536b58fc860551\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"82acb3114a281744\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"50bb2b65b7493c99\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"3fb3542eb357e492\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"48d5cc06e020fd69\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"2f0e33557fc855cb\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"ab1ef06f5101e049\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"26feec842e3c71a8\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"cd4b68de1574cbc9\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"8cee59cedcc25125\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"ce5b41f7c5c234ce\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"aa10674533748acf\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"6d33b26095a9add8\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"d0a7723b579209a7\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"c92a1e05729f845a\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"53ac84e368143631\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"86f7166bd06867dd\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"10c2a8bac9eccae5\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"f21a443f3a23554c\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"ba78129cd34955d8\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"bd95b832b9d1d7a4\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7be468f5fdb6a84d\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"9997c0048f553caa\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"806b817d60f0dda7\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"db0fa4aaa17a8a60\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"0bf5dc761b574404\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"d17cda077fed1642\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"f319a3636855fa95\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"ea1eef2995b0b7ba\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"986696c20af7076c\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"73425a63be5af733\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"ecdc8866b5d73612\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"4e7e198b6eca1871\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"38a2a83c119b9c8b\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"5836842cc8560e4a\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"259e2ac29e5c856f\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"0dd409862cfc46d8\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"0d6426201721f61a\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"f15dcaed6af4a8e0\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"fe2b59c7f392df35\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"ad9e5f1b0236c956\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"0156855896df3e8c\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"37d7a34dbed5496d\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"425e25c65a00b0c3\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"732683615404c871\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"afc7ada90830c4a8\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"82dee51758fa616c\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"64ecfa9b12f54392\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"420e2376b8547466\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"9c8f0b116472012a\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"9a5f1bc6392a8c23\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"48784ccc85aa72eb\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"b9ffb1c67e5f0279\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"1827daf903b2e71f\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"6f7e9aadc66dfe17\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"66b91071e719c74f\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"9734e68a18a1e401\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"ce6e1076538684a7\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"e1b3bbb278cd7e1d\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"837360fe61869829\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"db0ad0e819e8f5a0\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"c4cbf266cc830181\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"013d6ba46ee60297\",\"/knowledge-medium/src/plugins/recents/index.js\":\"99f2fdcb5a45c837\",\"/knowledge-medium/src/plugins/recents/target.js\":\"99c1422dd59b1daf\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"0005ba2b17f82ec1\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"940f63a4deceeb07\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"0ab6b4b89ca85647\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"609fc4f2014bbefe\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"acd294d727b25538\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"d96d2414538edc45\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"1e0215bae96c362d\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"d8703fa98874e4e8\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"895f5f995d8765ba\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"637eb662c2c51acc\",\"/knowledge-medium/src/plugins/references/index.js\":\"bc493ef534c20385\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"b40d114ffbf9aeab\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"a35f0746865af3fa\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"dadeb2a6e0f339d6\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"c2d3707ef6029708\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"84c9acb012d2eacb\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"51a6d28398a82553\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"a1a04131627e9435\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a94984079090a90c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2c024133b90832e6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"265b4dbd29e270ed\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f180a1673c2c4867\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"234719757f1d0e3d\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"7a5d3eb3d779ffe1\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"71ce957231d2633e\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"346a8c2f17afe0b7\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"f92b051aa49b4c63\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"87e2f2b269be4ea9\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"67386bbba59a6e9c\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"80911ecbd9513bf0\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"c89cf149dba6fd1b\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"c3771cbfa1a4298e\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"e338a8fd22273e30\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"e46648fed0c558dd\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"18bd698b7a8c2b03\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"1717ad22ffce3b95\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"ec5d09d21e14afd9\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"1331da79c76478a7\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"5c8d077e2e496eb5\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"d263add6df492675\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"f7550b0dbac39ba6\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"d33d8385831826be\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"f09d1fe95f67f92d\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"a78f74b494b4d250\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"3f9670263aa73ab0\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"31b285cb7a4c530b\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"bc398561281553da\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"013de0d9775e7dd9\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"9fcfd727a63c9e97\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"5d5942c10ae1e5ac\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"aded63b8e068d37d\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"fd72870fd22d1dd6\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"cac08d22249b7039\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"2ed01a3dfc6c3602\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"3fbda35f29768e8f\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"6ca06eda658c245b\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"8d48a76507b36369\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"2cfd97096398262d\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"5430ddb93882be32\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"e247376e48397355\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"2c92f16b87021666\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"05849b3dd8724558\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0d9a3a594bc9ae7a\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"c34388ea2cb112b3\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"7e0b732a777e1a5a\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"338f244f47ce434d\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"ed53768ace2adefe\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"45e12b5f2ecaa55d\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"3dee0871945e6d08\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"53e266438634deb6\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"3df5dcecf5bb8314\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"56a6b5e58d2a36d4\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"d963f9f1dfa05f5f\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"ce58c88847258b39\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"65043572b7f6a92d\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"45d4fe9d71aaf314\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"21aa2f90eb9fef1e\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"91bc1bb9dc4941d6\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"5a25fecc9e41e98c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"831e8726fd0e32bf\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ecd4306bc6f84c20\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"566197229077b2fa\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"71ef118ee0803601\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"99dc5f3943663af1\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"efef9be35b754737\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"8b131ff4e49034c0\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"4a9c4cb257305579\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"9fe0830d7e9688a6\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"655be97cffd3206e\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"88508b213b490b40\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"80caca05d654ebcb\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"5e11db712496e4ff\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"7227dfc312e12ed7\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"0ff3c0c47c5734d8\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"ce20d18b9c29004c\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"e7678e7fa747f14b\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"5228da18bec4368d\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"9d6487f80e90c367\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"534fa608d9ebcd11\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"3e6789bc187ecd78\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"aadd3b47afcb8c08\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"101c9d7085673b6b\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"4e14295059ec4a60\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"d9da8f26bda51368\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"26f08cc87489eedc\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"9510b1f2d49538dd\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"52c0b873e42a9c52\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"df9e6234e50ddb7b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"b461da83116f7a46\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"daf3cf9d104de3b1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"a094b3a5789f1a93\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"fc99581062e4d75f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"6c143df00d3afde9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"98106d72e92438a2\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"35aa7e56fece6948\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"6a7899c9b0ae74c2\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"d65592201c16be81\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"c845d860fd0e9073\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"f68568dafa3542b7\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"ce57f8877d27d0a6\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"b8e838736d9835fa\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"3c4b32bea4b122fc\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"ade7d6a8a840edfa\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"5d594dd130be122e\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"82b3970fe8d1951c\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"aedc5d5a8cb5b4da\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"7622f42d5e14973b\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"c9abb545e98183ce\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"0b122ea5caeb9fac\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"8621681f1a68d87c\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"2d5a4c0ed7d95137\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"2410789343e643e3\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"814508ba51ae0cfb\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"cb432e198f8f9901\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"2b5e3358f238f8b7\",\"/knowledge-medium/src/plugins/tables/index.js\":\"0022710b88206478\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"7799fa01b1413a6c\",\"/knowledge-medium/src/plugins/tables/model.js\":\"1012507fedb107f7\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"df2900449001b9e4\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"e93bc26cf33c9ac0\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"2d487cc4383df682\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"c27647d39ceff6c7\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"d910dda89c69d8f5\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"571070ea78274cbc\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"2574cf6538bb0e29\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"011c4cc6a6c2d6d7\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"284e2cff0448b272\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"d3a348e15eb28ec2\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"d577f927ed014a9d\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"cbb718858f7715ed\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"156ffe304b9eabc9\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"6106064dff40e14b\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"e383c983366afcbd\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"1ea74bc67010190c\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"f9695da4b8924cbf\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"08d905297ce2518f\",\"/knowledge-medium/src/plugins/todo/index.js\":\"95bdcfd96b7691e4\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"8728bde3202059be\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"4badd27589393237\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"8381bb87a675115b\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"afcf18f1b4b7caa3\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"f11fb4acf0a2a6e0\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"ab739c3575a46df0\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"95f9270be31ec237\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"b9e69444135892c2\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"99b7de6f4a74a9b2\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"b4ddfc3b7182ddd8\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"a45ff4c2f044dec4\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"5a270d9f31c214a4\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"53da685570019211\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"985dbe5a33e6927a\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"c5a1f47d5511d343\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"542fe1922424dc1a\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"ff7ae7f553be32d8\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"699d8f57cef3a34c\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"00af2bc7ae4e880e\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"b0a9ef97fa7c2a39\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"a70c151c8f5888a4\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"4862c9d35e2a8233\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"cee41dd28ec164be\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"6c35462b1fa991d0\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"1a34910b669d40dc\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"ab456cbd2ae6ac28\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"2c5144b7aa7b72d0\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"6bb844d4f59cc9b9\",\"/knowledge-medium/src/registerServiceWorker.js\":\"4770e77e1c10d719\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"7e50a2dadf20bef6\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"0a5d7e3f6ab6eace\",\"/knowledge-medium/src/services/authStorage.js\":\"7c8877f5cff9fd52\",\"/knowledge-medium/src/services/powersync.js\":\"66632d2f8c8d291e\",\"/knowledge-medium/src/services/supabase.js\":\"558098b7d7cec691\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"ac6d511ce1d226f3\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"d8126d799b2a508a\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"1194573e763569d6\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"fe6e877b42660a7d\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"253fecff70d6721a\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"92e657c20bb9b10b\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"829d3acf9ce86214\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"4872f1ad33722d7f\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"8b53f47ba569f7b3\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"88078146538511f4\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"aa5318930130482e\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"2b51a92cfbee4f69\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"0e5cbfe93eb4e309\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"869bee09bd6de0f0\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"3343cb6c9a8959bc\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"d61b47da4b0936e0\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"ba6900657bce0569\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"1968087ad4ccbe71\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"052111e3c033821a\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"a40562ae604289ac\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"478dec07a12ed15b\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"11813e6a2af98cf4\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"be0096baa29eec64\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"beb9b51a293c7e20\",\"/knowledge-medium/src/shortcuts/types.js\":\"7d7a20596e230ee8\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"ce535c6ba10955f9\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"5d43bb8714949798\",\"/knowledge-medium/src/shortcuts/utils.js\":\"80380394ab8920d9\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"16fb8bc922f83a49\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"32a4cdefef42620e\",\"/knowledge-medium/src/sync/byteTransform.js\":\"3231b5ec5c01ff41\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"f65af2500fd4f8b1\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"f9092c039011dacd\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"2af1f11d7218d019\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"70099d68974c375d\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"3fcd2197754e0254\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"4c889b674c21b607\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"65f2624af9a4ac2e\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"e1ab59946a2de025\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"20d2ff1e59de95a4\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"1e594c0a5b14a090\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"5116a52f93c0e17e\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"cd5f04e49501a07b\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"48d213466e7f1182\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"3672806040075de5\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"800f648eeb35b1bc\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"3c641c6418ce3654\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"66d4528f40fed7b1\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"aab01fd88f7cb15f\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"f82622c5c27b9a75\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"127f7915d4edb85a\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"07349167153507dd\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"fa4a7a9522cf0273\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"49f4f8221832574d\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"da7e3fefb4b2fb0d\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"b41fd0d326cbc5af\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"ff80c5533859436d\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"387b01aedf74e7c2\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"a73de4397a29f785\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"3d6157180530fcb4\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"c8eb3ad6b4dfaea6\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"6427392dff632570\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"538e2921ad77ecfc\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"3f1362d3859133d0\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"b9fb79036527d3c8\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"a809614014baf5a6\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"bf19b8cd7a1ae23d\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"1d85113ab895df25\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"a0194ae967564d2e\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"4bf3d7ead515ab4c\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"2f1481a54ab8c60d\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"3bc222cd625fe96e\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"f11073c2599f7c47\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"43a4179db08b8ddb\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"389bf4aa9d169ace\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"90d63484f4f31ed9\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"86ae96656eaf8141\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"45c667de6ffd3c09\",\"/knowledge-medium/src/sync/transform.js\":\"ce1b689467badc1b\",\"/knowledge-medium/src/themeBootDefaults.js\":\"2e4b5d7a0225d810\",\"/knowledge-medium/src/types.js\":\"2aa4ff65249755b6\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"101bb8ae5dc2329a\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"23822940e5d0b692\",\"/knowledge-medium/src/utils/array.js\":\"c4dcbfa057389bb0\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"4ccc2a6a9504254d\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"f616ad3ece34bf5d\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"b4bef7cc69d3d644\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"d14dacf008c96ad0\",\"/knowledge-medium/src/utils/callbackSet.js\":\"572317b29beb92f5\",\"/knowledge-medium/src/utils/clientId.js\":\"1ad9f5f490ddaa7a\",\"/knowledge-medium/src/utils/codemirror.js\":\"b1b151823b17e94e\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"35c810e554c5d6a9\",\"/knowledge-medium/src/utils/copy.js\":\"8b0e65e4f549db63\",\"/knowledge-medium/src/utils/crc32.js\":\"a22ed1718548421c\",\"/knowledge-medium/src/utils/dailyPage.js\":\"9746dc206f3cb31e\",\"/knowledge-medium/src/utils/dbForensics.js\":\"b50ecda14b6df469\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"485eeee5058d815c\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"34bbc79a55365950\",\"/knowledge-medium/src/utils/dialogs.js\":\"e2c03b58ef8fa557\",\"/knowledge-medium/src/utils/dom.js\":\"220f9f68463d8a32\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"fd4433da4ddd60cb\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"59b07406f4e0d262\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"9a13aaae8327ee16\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"577c124cc22956c4\",\"/knowledge-medium/src/utils/flipSlide.js\":\"e0b9452c4e2ef817\",\"/knowledge-medium/src/utils/fnv1a.js\":\"b626f1f80c529e6e\",\"/knowledge-medium/src/utils/formatBytes.js\":\"19c3c1231ea2e5ee\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"bcef0ebfaaa5ba17\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"0fbdf9e572d71a6e\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"194b6839b5ad0a10\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"13de1785bf209165\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"eee885e9244cf455\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"372a35f0b99c3a8d\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"3aeac13f73a2a2eb\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"1d2b5814558b7dd4\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"6bc542ac97bd4c92\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"6badcef96d43906a\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"0cf28b4f5cf39cf6\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"2e54f55a69a571f7\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"38bfe7de510bd58a\",\"/knowledge-medium/src/utils/markdownParser.js\":\"9beaef3551ad583c\",\"/knowledge-medium/src/utils/memoize.js\":\"0a7e24b46bae0db3\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"2f99b20d184f074d\",\"/knowledge-medium/src/utils/nameList.js\":\"61e97e5efbcc8ea1\",\"/knowledge-medium/src/utils/navigation.js\":\"b0d25c3185c9a3b8\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"ed0e60184ca24e6e\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"639172848b5a8611\",\"/knowledge-medium/src/utils/panelClearance.js\":\"c1794e1775eac2a7\",\"/knowledge-medium/src/utils/panelHistory.js\":\"0205b03c774e6704\",\"/knowledge-medium/src/utils/panelLanes.js\":\"932e7d13c4406c09\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"7f122b8c3f095586\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"0abeebb0898915ba\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"b90ef099310615ce\",\"/knowledge-medium/src/utils/platform.js\":\"34fbef945b283c53\",\"/knowledge-medium/src/utils/pluralize.js\":\"e64ec90ece9408a9\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"817c14fab0620427\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"6fcb4267f010a631\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"fdf81afe507ec1be\",\"/knowledge-medium/src/utils/react.js\":\"84ce47bd14a806e1\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"378ea7d19338c1af\",\"/knowledge-medium/src/utils/relativeDate.js\":\"d27b7c8701b8f6b2\",\"/knowledge-medium/src/utils/relativeTime.js\":\"d60f7e4f5b530b07\",\"/knowledge-medium/src/utils/renderScope.js\":\"7f2266cd146d6dc6\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"964641c181887d9e\",\"/knowledge-medium/src/utils/routing.js\":\"34d2ee3d8a7a2a4a\",\"/knowledge-medium/src/utils/safeMode.js\":\"ef4dc527966c0e6e\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"474682c28696a317\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"6a67acd9583946e8\",\"/knowledge-medium/src/utils/selection.js\":\"ce3340b6359b5e64\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"d25db037ed998ff1\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"b20ee79d70b54931\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"77e61aac2f26e8e5\",\"/knowledge-medium/src/utils/state.js\":\"c5eff5ca164ef531\",\"/knowledge-medium/src/utils/string.js\":\"da84d5f7503dbcb5\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"3c8e1284aa563685\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"5961d01866a419f9\",\"/knowledge-medium/src/utils/toast.js\":\"1015ec16f0acdb24\",\"/knowledge-medium/src/utils/toggleStore.js\":\"526812377a4da4cb\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"7ef73367e3307d5b\",\"/knowledge-medium/src/utils/userActivity.js\":\"dd76212e8ed127c6\",\"/knowledge-medium/src/utils/viewTransition.js\":\"816a08dcea18fdc9\",\"/knowledge-medium/src/utils/viewport.js\":\"8fc397c178fcab0a\",\"/knowledge-medium/src/utils/webLock.js\":\"ffea552faa59b0f6\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"b4a733f33f52805e\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"5ee347f5b7715862\",\"/knowledge-medium/src/utils/zipArchive.js\":\"e7cd3ee616cb712b\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"821edfc184929f31\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"14c57ca87f0ad7bf\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"f1e24c0e5e522a00\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"3d6ef299bb934746\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"4e4f06597d5e4f2c\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"05a47a3eaf1dcf97\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"2405abca0920e41f\",\"/knowledge-medium/src/vendor/react-dom.js\":\"ff44c68d90eb1aba\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"16e55f55e5dbd961\",\"/knowledge-medium/src/vendor/react.js\":\"51f3cfbc3be0769a\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

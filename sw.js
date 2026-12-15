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
		buildId: "a58f9bb6ef04-acd33483",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"265650385e6941cc\",\"/knowledge-medium/index.html\":\"265650385e6941cc\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-DP1OSeYp.js\":\"1f0f243c053ba99a\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"f3d64f76d87efdd3\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Bra6wU0R.js\":\"9065654288474283\",\"/knowledge-medium/chunks/FacadeVFS-Bwp2JVLI.js\":\"a6caa721a0e49d8d\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BSC5Mfpb.js\":\"7726815a487c6ece\",\"/knowledge-medium/chunks/MemoryVFS-CvxPJBX8.js\":\"5bd1a4f76306e06e\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DQY9lOqp.js\":\"111a9eb7e186a481\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-pTmLkj82.js\":\"587438e91eabea87\",\"/knowledge-medium/chunks/Preview-BWwxa5Bn.js\":\"9d5f95b38e7335ca\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BtKYPk4D.js\":\"59d8bd50db796367\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-B8kYbOf6.js\":\"f44a125ac4fe4df8\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-B3Wm_Iqr.js\":\"3b101aab803d127c\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-B2BmZCDj.js\":\"5448ae9b96c12f42\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BHwgF2--.js\":\"ceb0a866e90df71d\",\"/knowledge-medium/chunks/react-BhtFPkvt.js\":\"34858b8a1327f480\",\"/knowledge-medium/chunks/react-BmU-AYKH.js\":\"164b8bf85089a1b8\",\"/knowledge-medium/chunks/react-CIKLx-Cc.js\":\"b6f9761aad074979\",\"/knowledge-medium/chunks/react-CUYYxG9D.js\":\"68127e75829780a8\",\"/knowledge-medium/chunks/react-DaW_Ndrs.js\":\"89a9f2784d4860c4\",\"/knowledge-medium/chunks/react-DmksvQuQ.js\":\"2ccbebf64fe1b1bf\",\"/knowledge-medium/chunks/react-SeikOVBP.js\":\"1df66d3048740586\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-_u7-awOB.js\":\"8063ab0f093c8236\",\"/knowledge-medium/chunks/react-dom-server.browser.production-LFmzwWgz.js\":\"eca04b2e33696e25\",\"/knowledge-medium/chunks/react-dom-server.edge.production--hFSYfyD.js\":\"4ca4cf9bc611f761\",\"/knowledge-medium/chunks/server.browser-D7ZGhTMW.js\":\"2cd75ab272e71fcc\",\"/knowledge-medium/chunks/textarea-DpIkmr6X.js\":\"bee29f61348e1f8b\",\"/knowledge-medium/chunks/ui-z4ft2VpV.js\":\"6ebdaa712f4af340\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"67f21853e6a87801\",\"/knowledge-medium/src/appUpdate.js\":\"cc85623a63e0e82e\",\"/knowledge-medium/src/appVersion.js\":\"1af039e12f224a99\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"22e1d1bcd8ebc2ef\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"b38107602c094bd5\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"37fa0a9353206198\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"e6184eea9cfacac5\",\"/knowledge-medium/src/components/BlockComponent.js\":\"943c88fd355803e0\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"a3c56fb32bf5dd5a\",\"/knowledge-medium/src/components/BlockEditor.js\":\"b2eeca550c22db83\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"4961b9c859d82e6a\",\"/knowledge-medium/src/components/BlockProperties.js\":\"d0a6777051116205\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"4d448ab3cbf7d569\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"239af58845647eaa\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"aaf45e6c4be51f41\",\"/knowledge-medium/src/components/DividerHandle.js\":\"5f1ed2e1c52c3737\",\"/knowledge-medium/src/components/DraftEditor.js\":\"d9ee0b7dabe3db4f\",\"/knowledge-medium/src/components/GutterPill.js\":\"5a265d905859c3f8\",\"/knowledge-medium/src/components/Header.js\":\"79c72e8344a1f47c\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"f98befb01eae2c9b\",\"/knowledge-medium/src/components/Login.js\":\"a3be9a102ae48e78\",\"/knowledge-medium/src/components/SourceReview.js\":\"5f1629254abf6d9e\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"d125676d0a87500e\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"b7fc8cd9ae5b0a1f\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"553be6c2069d16dd\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"6a2f9061bbf94ae3\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"1b279e18ba17792b\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"6b1ceb7c902a0da3\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"b9ceed7a2144cdd7\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"6b896c05aefd5096\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"13a9f651cf0c6dc2\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"2662f9ec742b4b88\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"aba57b3a137404a0\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"727169b873e6bd4b\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"70006eb0f0ecdb78\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"a2f61cf1e9cb7ddc\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"8c7320fb868696a5\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"f8e8a9c56d838f3c\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"4f32d91496a8f2d8\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"8dbba2483872b4d5\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"0f74d02cc4346710\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"0911a27611c4a538\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"d71748c30be32033\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"a97a778f597bab21\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"588bdac34a12d17e\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"a0261876acd24c15\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"5b18e9e7d0581563\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"2fa177e634832638\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"2668a10a108060e1\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"823e6f16d3f4d430\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"6231173d9d06c73d\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"70d9572d0d5f04ac\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"dec8b3647456eada\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"1b636341cfca5ce1\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"72b823751813cac4\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"935486976b04eeb3\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"aae5eda95ecb4601\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"0d77813c801c14bb\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"cc0185d41b462c84\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"eba120cf27bcfb28\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"f99406d17242e366\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"709c999606b7646d\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"0ec5e6dcc60dd0fe\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"51b53c70f228ebbe\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"18cc525b74d266b8\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"415372a2b039fb62\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"f31164d9a76c10a6\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"b0147453ef124397\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"0411431595576a7a\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"96a04a8aaf43ca51\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"312e88db95542eb3\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"5616bfb098dcc689\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"52fd24e1df7eaf6c\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"e0c3d5cda1879c54\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"f590a56f8339a847\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"6295985c7951f1cc\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"8462b5b6c7965d6d\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"1ee8a387f2802839\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"dc17f9ad307dfe28\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"bf611e0b5b3e327c\",\"/knowledge-medium/src/components/ui/button.js\":\"62b137b0ab963905\",\"/knowledge-medium/src/components/ui/card.js\":\"d8a6c0c8af907689\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"485fd884e6a20bd7\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"2616af04ed9e02a1\",\"/knowledge-medium/src/components/ui/command.js\":\"6ca3c1c99ef94039\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"43fc6db791fc4d47\",\"/knowledge-medium/src/components/ui/dialog.js\":\"9647877a461976eb\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"0f8f5aa5f0f69454\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"ebfd5741cbbdcbb2\",\"/knowledge-medium/src/components/ui/index.js\":\"d708ba46b52fd5ab\",\"/knowledge-medium/src/components/ui/input.js\":\"d0d4aa287ee72e11\",\"/knowledge-medium/src/components/ui/kbd.js\":\"8390517b70dcea63\",\"/knowledge-medium/src/components/ui/label.js\":\"577750b1b8a00fe1\",\"/knowledge-medium/src/components/ui/textarea.js\":\"bf056369a5b470a5\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"c17875a0d7901416\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"bc396abed4a72357\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"95b2f84ede7bbed7\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"440a4f56bf79b543\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"17673e4ecae05234\",\"/knowledge-medium/src/components/util/error.js\":\"4dbab0bded34fa17\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"aad7829f2d568858\",\"/knowledge-medium/src/components/util/suspense.js\":\"25f4a0cab21878a3\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"a52847827641e2f3\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"3a0c89b4471f8e03\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"605844005aa66516\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"b08c411d9a730037\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"6f6c2a2a45dc69c0\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"521f4601cc0d71a6\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"7a2f7099d40fbb1b\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"7fd4fbe09c31266c\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"e498e27fad56ca0a\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"8842b2ef604423d8\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"bb685edb38498378\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"c948d1ed69f6c49b\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"3ee4577a44745e88\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"7e3a2654e15dc625\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"d900c81f93b49901\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"46c22f7833613362\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"5cda73f3a698b725\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"16719d7d69178000\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"aab107e304f63ff4\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"ba16779cd434a428\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"b45fb29432e3383a\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"ea1f689e31b39dd0\",\"/knowledge-medium/src/context/block.js\":\"39bf322392bb3292\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"96d82cb0dabbc12a\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"9329d6a393475f77\",\"/knowledge-medium/src/context/repo.js\":\"149587fe977138a9\",\"/knowledge-medium/src/data/aliasClaim.js\":\"15ac8ff57c88eeb2\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"6e9fe8dd88bedecd\",\"/knowledge-medium/src/data/api/blockData.js\":\"2e466dbbb23caaf5\",\"/knowledge-medium/src/data/api/blockType.js\":\"7cc283267fb60f94\",\"/knowledge-medium/src/data/api/changeScope.js\":\"f18c443efd31efcc\",\"/knowledge-medium/src/data/api/codecs.js\":\"61144317ae74095f\",\"/knowledge-medium/src/data/api/derivedData.js\":\"bfd5164fa1becab3\",\"/knowledge-medium/src/data/api/errors.js\":\"a21584a8fe735d67\",\"/knowledge-medium/src/data/api/events.js\":\"15803a7812125319\",\"/knowledge-medium/src/data/api/handle.js\":\"22528297a389ed8b\",\"/knowledge-medium/src/data/api/index.js\":\"12549b5baffee535\",\"/knowledge-medium/src/data/api/mutator.js\":\"595e23e4d04a7c8b\",\"/knowledge-medium/src/data/api/processor.js\":\"5dcdf2e2439ecfff\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"859373a7b4383761\",\"/knowledge-medium/src/data/api/query.js\":\"4f0e5dcaf4e37734\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"576e25934b6f59dc\",\"/knowledge-medium/src/data/api/schema.js\":\"22528297a389ed8b\",\"/knowledge-medium/src/data/api/tx.js\":\"22528297a389ed8b\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"6649123120ad7139\",\"/knowledge-medium/src/data/api/user.js\":\"5fb77a4035b0686d\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"327b3f398f854a5d\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"4db8a60616d0628d\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"11376d55eba80986\",\"/knowledge-medium/src/data/block.js\":\"1a0439084827bca9\",\"/knowledge-medium/src/data/blockCache.js\":\"7eb3d195a7e0f524\",\"/knowledge-medium/src/data/blockId.js\":\"23ff3d37c5c9f624\",\"/knowledge-medium/src/data/blockLiveness.js\":\"4c1cb7466e46a34b\",\"/knowledge-medium/src/data/blockMerge.js\":\"18cc03c01b02e8ff\",\"/knowledge-medium/src/data/blockSchema.js\":\"936a3a9e4d8399b2\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"e64a9ba6b31e2bfe\",\"/knowledge-medium/src/data/blockTypes.js\":\"272de4df8185e0ad\",\"/knowledge-medium/src/data/childrenView.js\":\"441748363630f097\",\"/knowledge-medium/src/data/clientContext.js\":\"7be5c7542426ebdd\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"166b6c7af0f4fc0c\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"79cd0d3d54e86c90\",\"/knowledge-medium/src/data/derivedIds.js\":\"bfa530aecf687c08\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"5cc25edefbb6b556\",\"/knowledge-medium/src/data/facetBridge.js\":\"e8e367525d314b55\",\"/knowledge-medium/src/data/facets.js\":\"d9a8fec57d41714a\",\"/knowledge-medium/src/data/globalState.js\":\"a1a9e880a8a6f11c\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"b94298876c107903\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"784a0c43ef275ddd\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"36a6719c0585dd55\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"ce223e1af533442b\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"7a983c329c1c9a19\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"ae45f6c35c7e9b7f\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"975b76ca5d884497\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"2348d8b93ee8988e\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"4ecfd3f6c49a357e\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"925c3fa21ce71e31\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"cdf2e4c43eb71af0\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"9d7052101473d98a\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"b021c505ef0d3de1\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"4ae0f115fa43055d\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"a5c658f52ccf9624\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"0db97d2c2d1a8d10\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"24bb0720010d5e93\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"ce1cb3855f6e903f\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"50db8736cd34800c\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"9aae20eafcfab4ef\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"6e44830104c210b9\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"e075fbccb065214c\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"e514ba01069c59fb\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"574876e690200b3f\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"6714344a1f1a78d2\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"bd1d93ae3fb5568e\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"d8defe22cbbec1ba\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"55640f79f706adc9\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"42a3513c057511c4\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"b96ab5dc385fb253\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"65459add3d97cac9\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"a549bdac43f4b8d8\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"f22ff912084644a7\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"98b90984ab6bd34a\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"c05ef7652a20bba9\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"a859924a1044bb3b\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"025b48eb5867c7b6\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"83f49a20fdbcdd80\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"9a7540541d768919\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"c61da85c572abd77\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"1945d0fce429439a\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"38bc274f7069683e\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"b7fd15cb1c39bcfe\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"94585ba3a149cf36\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"1dc5e65947a0a5d7\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"2930fbc78f7a267e\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"740de7ded0da0dc4\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"519ebff72b18b8d3\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"fa2865dc4c958615\",\"/knowledge-medium/src/data/invalidation.js\":\"490885df76448363\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"1f454bb2f02f74f1\",\"/knowledge-medium/src/data/kernelPage.js\":\"ca351342321b1c1a\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"c67faa62f303fca3\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"b2b673bb8a1c1dc5\",\"/knowledge-medium/src/data/localDbStorage.js\":\"7a2f05ebf6122748\",\"/knowledge-medium/src/data/localDbVfs.js\":\"1ddb0feed5bfaa5b\",\"/knowledge-medium/src/data/localSchema.js\":\"d0cb4aee1ceb7ac4\",\"/knowledge-medium/src/data/maintenance.js\":\"e099d8e60828e960\",\"/knowledge-medium/src/data/mergeProperties.js\":\"511e51efb0431702\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"76b29bc0c5ec2e06\",\"/knowledge-medium/src/data/migrationsPage.js\":\"1e11d4674931eac5\",\"/knowledge-medium/src/data/mutators.js\":\"5e78376422971e70\",\"/knowledge-medium/src/data/orderKey.js\":\"9885b6e190652184\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"45daeb9e3234d4f0\",\"/knowledge-medium/src/data/outlineSurface.js\":\"11e4a0e3cedc89eb\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"f20b2b18613a381e\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"ef6860480949df2c\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"16baf967dbffbcfa\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"13fb4ee205ed5059\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"a3e52252ff044361\",\"/knowledge-medium/src/data/properties.js\":\"349897aa278f4fa5\",\"/knowledge-medium/src/data/propertiesPage.js\":\"0a13ad20ed32bb3c\",\"/knowledge-medium/src/data/propertyChildren.js\":\"e62620c00a248939\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"72989c75421d3f91\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"b62e7e156b3efdd9\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"6856e68b9e51b65e\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"2c21ac4e8397368c\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"251a232ca43c030c\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"5f55425dfa2f9b54\",\"/knowledge-medium/src/data/propertySeeds.js\":\"e454a320f6bd3166\",\"/knowledge-medium/src/data/recentsPage.js\":\"e48fb6382a582dfb\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"ac33e793c17f4fb5\",\"/knowledge-medium/src/data/referenceBlock.js\":\"97e5819b09a6302f\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"edce2bb38e11e201\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"4964bda532ae59aa\",\"/knowledge-medium/src/data/repo.js\":\"965dcbc188b4ffb6\",\"/knowledge-medium/src/data/repoProvider.js\":\"2dad26d3dac3ba86\",\"/knowledge-medium/src/data/rowProperty.js\":\"0e864e5d93bf4586\",\"/knowledge-medium/src/data/searchFilter.js\":\"1187ac81ed4ac2b6\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"c0be812a3b62396d\",\"/knowledge-medium/src/data/stateBlocks.js\":\"19f5c8f4e13ff63b\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"45a722f03a471303\",\"/knowledge-medium/src/data/structuralInsert.js\":\"c1fc896ed2c87926\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"e33352760826d7f4\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"8b1fb2bf32da342b\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"b80aeea2ab7f7e45\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"323917b29e1e7bb5\",\"/knowledge-medium/src/data/targets.js\":\"e4a9bda557747a39\",\"/knowledge-medium/src/data/typeColors.js\":\"3f812961d64f06a0\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"49c1e8e43da2d14f\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"c6a33080c93f09eb\",\"/knowledge-medium/src/data/typeExtraction.js\":\"771088a1fc50fb6c\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"cb19e893d6915ca1\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"eca4499e259496ae\",\"/knowledge-medium/src/data/typeSeeds.js\":\"daeb7ecf409c9340\",\"/knowledge-medium/src/data/typeTagger.js\":\"2c0be2e0ab04c714\",\"/knowledge-medium/src/data/typedRecords.js\":\"a278b0923a9ba6f0\",\"/knowledge-medium/src/data/typesPage.js\":\"7bab92129ce86b4d\",\"/knowledge-medium/src/data/userPrefs.js\":\"4976c268e6885025\",\"/knowledge-medium/src/data/userSchemasService.js\":\"507b0ab599dba76b\",\"/knowledge-medium/src/data/userTypesService.js\":\"f2e22913bf4786f0\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"c7616a257b658c58\",\"/knowledge-medium/src/data/visibleChildren.js\":\"0832517b4f16e27f\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"cb2576012c5236c9\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"6fc7b947485d7694\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"33b21603a21a62fc\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"5ca820785cbfe63d\",\"/knowledge-medium/src/data/workspaces.js\":\"6cf37e68f8bcfe41\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"5ce02bbe6ae2015b\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"a7e5bdb2a2c46e61\",\"/knowledge-medium/src/editor/atTrigger.js\":\"4134e15e53774d07\",\"/knowledge-medium/src/editor/autocomplete.js\":\"401d9623f02404bc\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"7cc7fd6179721091\",\"/knowledge-medium/src/editor/contentFlush.js\":\"a7dbc1bc07293868\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"d0f1a6b1c6779c87\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"5a2ce592c3b942ef\",\"/knowledge-medium/src/editor/insertImage.js\":\"5cf176fa9e53bb0d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"2c5475cecd6e84aa\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"d72d1678580ba69e\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"60ee26ba76fa398b\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"3fbb6f4f152bf1fc\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"e4bbbf02edabbf53\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"cfe24d8861198e0f\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"1255104c3ca01a58\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"38f0c226ea7190b1\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"274831814b783367\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"bc58964063f47224\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"4a9794ac2df53898\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"8e4af2edf4fc3c3a\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"867dc55d048f72ee\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"d35f9fb1fdb976d2\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"3085188cbb24f99a\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"cbd3b0710dbe8046\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"6e3d42d4b6ec07ee\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"f79bd5b9355369be\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"d838a1e9cc39e452\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"38743ef3aecb7435\",\"/knowledge-medium/src/extensions/core.js\":\"3f323f25a20e2c62\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"0397ba041ae8fc32\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"052b16e8bac4eaad\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"bf40e9334b219580\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"2abadc0ea8fc6d11\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"687f45a7ec43252d\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"8d22173e9927c2b9\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"61b02732cbd43241\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"e73dd22da39402db\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"5e4f858830630fca\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"96cf825bcc4bd7d4\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"cce056ca390b8400\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"b9a5c94fb95108e0\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"d0f178776b3dc6c1\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"aa08fd906c0bbe90\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"5bd833f60a5d3495\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"53ee336ff577ebe0\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"0ee24703212ea67b\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"46527cc314bd753b\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"b3317f17e046ab3c\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"2f23e87712b688f2\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"39778c1128bc891a\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"95cc1b09c8b5fa7a\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"f810938f58ebf675\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"3bf39a83586340e9\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"3b542d6998bbba76\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"25bb90e959ed56bc\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"bbf0b765ec8befe2\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"204c1e0b5cb15bd0\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"6b77f8e34df31c32\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"a085e7ff55440ef2\",\"/knowledge-medium/src/facets/facet.js\":\"cc2dfd80b4180d66\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"408bae855fb5071e\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"29b36452675cf176\",\"/knowledge-medium/src/facets/togglable.js\":\"9e295908a2576f90\",\"/knowledge-medium/src/facets/variantFacet.js\":\"2d82ae89636959b3\",\"/knowledge-medium/src/facets/verbFacet.js\":\"3ff100546d380bc1\",\"/knowledge-medium/src/hooks/block.js\":\"fd731460cab9e462\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"ec0091b1ebc520d5\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"3bfc41005fa19ca3\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"156fd7f4725efbe4\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"304389aac25be843\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"c9fcecda954ae96f\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"a29e00a36b13d312\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"a964f3dfdbf7cfe0\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"771a67bad521a4a8\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"2969d268e02cabfd\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"87f6eb31001a05bb\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"022fadcb9852a32c\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"39bdd4b9011755f2\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"bc6c8db0c70c620f\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"dcac6ef2d60231a6\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"3a67a9ac481e87ad\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"7eb6d2f456f110b0\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"408d964ba32dc4f9\",\"/knowledge-medium/src/lib/utils.js\":\"fef5db1a11776fa6\",\"/knowledge-medium/src/main.js\":\"e777285d8b595eb7\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"17dce1793bbab9fb\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"25d08c9dbe021280\",\"/knowledge-medium/src/markdown/context.js\":\"7e865bf887921769\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"4f3ac93781a786d8\",\"/knowledge-medium/src/markdown/extensions.js\":\"36c50ffd1061c7cd\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"047c8f7db14f0a08\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"cf79596d52e77e7a\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"98b3210eb8bff91c\",\"/knowledge-medium/src/minimal-editor.js\":\"ce7e3f5c05aac99b\",\"/knowledge-medium/src/paste/armedCut.js\":\"0314ba0e7eecff64\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"924a880461a15383\",\"/knowledge-medium/src/paste/clipboard.js\":\"d30ae2f3e58047fb\",\"/knowledge-medium/src/paste/decision.js\":\"8d5865ed0d6ec7f1\",\"/knowledge-medium/src/paste/operations.js\":\"4dec9f67d6d226ac\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"003d0ad72d2326e9\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"b9083bdb2ccf6631\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"0562f25c472b9995\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"e3e51560f1292cfc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"68b1179735b0277d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"f3c8fe2b38cd5f32\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"0768c5ee4658837a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"5895832889960371\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"fd97e81b14284e1e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"520e859cafefd7b6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"374ce61491ee408c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"7f2ff36af1576f16\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"90a520524aa0b71f\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"7d8c310f9d306771\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"64cb17fb48f17416\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9659b00576c9e0cf\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"a6276a2063a8a2e4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"347515659f19c6a1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"03fc6784e0b7a0f2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"a090204a69cd9f1e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"76142f5accf31caa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"2cf375dcdd0d0cb3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"42c05456ada02466\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"8d803e24d8cde1ad\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"0f97b04e8647e5ce\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"d6ad583e04ffbb69\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e74523caff15b823\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"48e4cee206abe16e\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"e6d80e78c8c142aa\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"0b61f42e890667ab\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"93f94226b62eb239\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"c54f43b4c2d7a304\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"0490f2bba555b2d3\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"1f320aca41e54de4\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"0ef3cd1be70ae633\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"7eb1cca9bde46d51\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"fd68c831fe8bc67e\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"ebaa433eb0e9da09\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"2ae91a3a757ebf8d\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"0445871235f73626\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"8c41d08ccc9b12d0\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"1f7005c3c993c8e9\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"b28a2fba8605b94f\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"f565c879eee74c35\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"6446c8abd2b335ad\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"c48280eb1845f8af\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"03deb8857a733463\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"562ca7f7e89bed6a\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"9972a258586ae548\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"ca878b85e2694a9f\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"cdd65244af2cc177\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"bb14715209ff9533\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"1c9f5bbd273162ef\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"5ca2f9f8466b3124\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"414ce593adaa1224\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"5483057bdbbeecec\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"b7370dc6ad8e6dc0\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"f460e39be8afec36\",\"/knowledge-medium/src/plugins/alias/index.js\":\"24fd9136fcfb32cb\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"456cf5914b645c21\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"dfbfc25b78bb6ea5\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"5869ac9aa1fd43d7\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"ed3f9898070e4885\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"ac5e8fdd72bd6509\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"ab5ceeca81505388\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"a098154990f7db9a\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"d2cd967cb94ec92c\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"9650d6e0e5a44875\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"07826f20ea7c307d\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"b8c3cf20e49ac3e5\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"56c24b995a2367df\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"a3103ebeaa57138f\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"cd6c6a7129a5067e\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"43f6093db55a69fc\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"d35828f6522a223f\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"f45f0b2b45133aad\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"bcad5d34d3038256\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"f799b48349902ecc\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"8bccd5e82c67450c\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"b6a295a6a747bfef\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"126e45ab096417eb\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"cac7fc62510bc82a\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"044d2ebba2bbcd0f\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"46c025c3b9edab63\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"8e870111772c3cb3\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"c78055eefcb9ee16\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"4690ad2cc7eda889\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"6af4a4d9cbd236eb\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"cd9985a0a30d84cb\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"023166fb441672d0\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"252187c6ccfab6b1\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"82e85f1892a5be40\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"9f38cd4b0c11e941\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"5c62e71a0be46d07\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"685a195a418e3e16\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"8538d63a650e0f7b\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"7af18a5bdc165006\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"e7b7c93397126b93\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"63d544f656afc480\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"11867c56f00c86f5\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"dffd446f2cd3a514\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"7f382162f60a7f62\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"629ecfd6ca391371\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"ea529b76c068c962\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"b0849114bbace3d2\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"ce0a0c91730b8d17\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"40c08db3f46fbbae\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"03b461757859fc7d\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"782796723671e743\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"61b8b4e24163912b\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"fc7ec7f8e835d904\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"1884ff74488cb307\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"8989ad2a8f1abcb8\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"26def03758bd0d62\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"761ccf09d18108fc\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"331d4a5988b84a3a\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"e374542d98103d2c\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"6db31f8433d6e88e\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"45c86c2dc15333aa\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"dca0ad631c31f1fe\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"20bb04fd214d5e9e\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"e249c10808d3c161\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"39c8331ce5bbe051\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"ce524348b8e09d2c\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"b413683fdc488ee0\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"0cd80a0f11f64df1\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"a56fb3f6357f87c0\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"799bef933843f930\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"98da35346fabcb34\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"080ecf08c5c3804a\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"e337234047e0c656\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"bbde793fb2471fd8\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"c42a0fa45cd718bf\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"d7b41b8ae6c4270d\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"4fcb1f164f5f4a94\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"3f976687b9905c2b\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"266a29bde92a2bc5\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"a2901121ec7c8a91\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"c4f32eb876667cdb\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"6087c9936e5c26ee\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"14132b80cc671020\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"f8ac15cd9e3f6d99\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"701d27defa9c1a64\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"1228b642c124ddf1\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"0861b48aace1d3de\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"6314cf6b4010c02a\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"ed7489e2f3f0123a\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"06e7e0d80cd31bc2\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"fb9295133269e506\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"a48eb4cf7a271de6\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"ef3d6dccaa89d1bd\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"29e7c67780a6d0fb\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"1f26a2c2c7ed052c\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"bb84a51d551f9389\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"0e2eb7506ed32f97\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"fb5f25051e3700a4\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"996a05bd4d2121a4\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"d4a3fa7dea354f78\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"e8a782d8fdc969fa\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"77d9e8901791e189\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"567185b880a1a148\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"e0a12a5afba42aa2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"32a14753708ae456\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"5d1835624369e9c3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"eeadf7882b44d62b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"27703e743576beea\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"782f2e7e2599df4c\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"cc60a61bb5be51ca\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"3714819d5aff2727\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"49ef873eea66ed61\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"f479565c05d40979\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"becdb58b5894ab42\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"ba1951eb9cb546ad\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"3182fbcf6b00e6b8\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"c7b3ff6c1e3bff9a\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"3dc1ca40668541cd\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"b88c1191309f7586\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"5c2d66aa5f64abae\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"e44d49bf216a60a6\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"6ce76ee814f6e211\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"7457df67489cadcf\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"7b254de49f1f89e1\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"c09a49a580f3e482\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"549745b7b350f80d\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"7668af4049149cf2\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"92c4b1736fd0ab35\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"b1c575dece85b96d\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"47ecb875c59a16d1\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"c5d6265c70677b76\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"76845decf17b7435\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"4d600ae13b003e1e\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"e8eaae925d8a4a11\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"a7a15448fb8f4aa4\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"f06dd677d371cb04\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"b86b8b42f9cb8b17\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"a485184dcf23bee1\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e17085b3df4f9258\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"27ff085a0acfedbd\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"268426b7a44140b4\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"849fd87fa2bb1658\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"831be4da4c9acb9f\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"046f7386fc32b786\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"574b983a49dc52bf\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"e1e0e84b1da1d419\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"817e4cb2daaaf0e7\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"1e1dfd1afe5c3a7d\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"8fe75e610d314536\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"f08d6cabc1954094\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"d44d604ecc263375\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"67e0103e8c814efe\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"499d4a4d269c9959\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"68776be02e966664\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"a4b159fe82896c79\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"5538535619239fe9\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"c848cd1ff9ffe36f\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"18735cf020a2536d\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"b8c62fca5aa0a6b7\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"0b1a8a2e84c0d5cc\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"9f37bba401227d63\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"e9527359277ebaa0\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"f24f7d9b85fe6df4\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"4879334600bae4f4\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"5923c9c6d6ab1fb0\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"2b7225124271036f\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"de92b55f35889a64\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"5489f56b56809c92\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"21e07af57fbdd717\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"f20c85710794590c\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"597ba2f448c8b9ca\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"5e591ca948a4a894\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"26f97a4b53fc5637\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"b6e52c245fdbb25a\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"9e0bcfcdc771f657\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"b620f74620c258ce\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"ca68324521964e99\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"157a75dbbecb42dd\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"38e8cd2d5557f9b5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"79ff299cc3f0e95e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"2b5b0bc2aa20a29e\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"2c39079a4e405f5c\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"8f08ea59180a77a7\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"5e497238a94060ba\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"5a4b989c6800e17c\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"db6ded7e069fd70f\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"dc65ed2cc675db9d\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"e6d3ed16c0d31fc6\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"ecf0e48f1ef4293a\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"5a34867e58030b1f\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"91b7274982796d47\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"94ac70a93d195140\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"ce13deaa285ea455\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"63abe88a6d4d4c3a\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"30579d6004f9af08\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"5b08d92be5663549\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"ec182407b67d7c43\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"c8212a8168628ec8\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"1ceed985cc075046\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"39f70bd8936d86df\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"7f22a664ddff18f9\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"3826ac2086a8cc4f\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"f3f58cdbe8502133\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"d9d2f0ce514c5362\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"413d750ef2889027\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"1ecf0f5b7faaec26\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"cf4dd9af3399015b\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"06a2c922db6f5997\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"a95b27dc91d1203d\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"8167807f5cae2796\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"f986f326b1a923a5\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"f0a79dcd18021e77\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"a4a36b79a90f3e98\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"c305ec4958dac771\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"fe3f5a30a6711f3f\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"ea00d9a4878d467c\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"c95bf536cb7c31b4\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"faa05395009f13f4\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"0c56ec08b301ede1\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"cdc306e31d736976\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"26d146126fb6218b\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"d81c375e12fee26e\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"ba45b58fadec8746\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"0a135fa036a0165c\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"3765a3aca0af26a0\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"f9fd7c2df0fddddd\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"6aa69a8e578907b2\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"f0608ae49ef45427\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"ff30c059eccd40c2\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"cc727c5072a82f01\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"4a91ab5f2c63a3db\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"9371981729e6b9b3\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"84f775a543e4c8c2\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"25e7e97169ae7e19\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"0a63576ebe619c3e\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"e2dd1b30ccf587cc\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"7b9dc44bfa8be62d\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"282e91fafa9b9d87\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"d7858f86c7abd838\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"9296b117aaebecff\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"c126359c5bf4498c\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"5a8fc27cc6c54039\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"bb36eae535acbcbc\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"a70c8ea1223f05dc\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"ad1fd64e79bfe03e\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"3f46740d194527fe\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"f5adf95795fe01d8\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"94a1d3342a320147\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"3bf079106ce2f904\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"e67c09e091ae95ff\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"f839d5387eacbc66\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"33868b36f74d8c09\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"da49b65ec3706c2b\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"2093d5a14dad2512\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"21c21e7b2f0e427a\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"90b18c5bfd2769ec\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"ab937324c9511918\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"25915e7115c3077c\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"34a8e8afe6c2e043\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"820e54bc5b043606\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"b4b041470fb1c4b6\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"db0db815ef3ba88b\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"855e67afd6edaf66\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"18752b32a03cc4d0\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"2d7b1e34ffbd8e5a\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"c27774a15ee14842\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"c5b5d03d28ecaf35\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"0c3dc60c56d84d10\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"5659f2fa5dffafcb\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"bf8ec54067d87c66\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"804402d24ae89fe1\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"022c034a3a1415df\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"2facddf490b64e4c\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"f2633bac855b563a\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"181043c0b0c00f44\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"98fd2c5371d59516\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"a61cbaf3bb4428a0\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"366674140f6122f4\",\"/knowledge-medium/src/plugins/geo/index.js\":\"2a96344a170a8f9c\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"02180bbe91e51d3b\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"b035f0fd88358f99\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"617d72031cdd84ee\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"262f474e33d620cf\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"69514d6e21701ffd\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"d6f540ea1ae1194f\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"b9b872c53a51d10c\",\"/knowledge-medium/src/plugins/geo/query.js\":\"149ed82278d88853\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"b2f9ee3adbbcbd06\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"ce5f67d947055140\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"22940bea11645255\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"d54bde4f085d4712\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"0c025f22ac218738\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"8379644e84bbaf26\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"0f219c7d254ecdd7\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"a8c7c6c0186b77ba\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"a6fadb895688ae17\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e48c5254292a67bf\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"e2312dbf314bdc05\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"611a00335c9d03aa\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"dcac040718bca70a\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"37085bc5d294e263\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"4fd085012799a78c\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"12a8d0fc410dd7da\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"0a24f7edb031350e\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"5a3098fbfb5c4c6e\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"53bde88936bd2167\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"8079b98090bfd0a0\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"eeafaafddbccc689\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"2bd8f597750a3ca6\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"641abca7a2edead6\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"9e069825d33da0c6\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"4535dd91fe666daa\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"4e3729a53fff5666\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"6c651d04609c45d4\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"bc2f0a54a753a39c\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"91d923d0b989be58\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"697986948a72a8c9\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"b55ccbf7d4dd2b20\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"a81f4faa53f89ade\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"d1f130880e5ba8b4\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"6ea7a335a06411d5\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"55037e1312b995a7\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"1c03df1e6f8c98f5\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"adec1aba6876ac9b\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"bb4a4441d87bc04e\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"4297e63b6fe13a61\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"a9b81ea5c93861ad\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"4fac7dd6890725a0\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"77f20a6da5867e88\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"3e2d10b6b385f5b0\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"3b7c4472ce0e3ca6\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"c410f2e01190f140\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"7da901903a1c3797\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"efcd3481c7833a93\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"d023ef44c44e3734\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"6b24d0bbab599a48\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"708df68699a55d6c\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"d7d61137a088a72e\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"18f9054df3bdb372\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"0402ef0a7438403f\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"464a0a74746eb98e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"adb0f1031e2ec757\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"9626b75e0bf42c11\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"170e9128b9108930\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"f0afea71a47d5c22\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"2ee8a52f9e92f355\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"996145891c285f1f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"9af6991e19dff9ba\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"ed0fffa18144a9fa\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"5b4c204712e16971\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"fd289f40ea0f3072\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a88fad1408df19f0\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"8d22136996238cc4\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"88221811ef720ba9\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"97181eca0ed40ea7\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"f63c4cb5f604517c\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"5274f007a8b42632\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"6723fec7de9b32cb\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"53a22966c37ffb35\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"dbd134e01904d07a\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"024b02a5fc755b2d\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"292c6443fa42de0e\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"965d0d3968b8707b\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"756c9e6a4cdaa26a\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"b1ffc2ada4d129ed\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"8a78c479d24bf743\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"df29b8e8fc106618\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"f2729b31c7a5d726\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"0779e7abc76e82f6\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"72958d6433dff960\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"e1a88e65f6a6a597\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"7e220a65a4b1ec70\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"76fcc4c2302a7333\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"6492b8735a9bfc47\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"07fd8fc9dd4af341\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"da94a975d7893f88\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"d7ed92c6ec9e859f\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"a3d4c25bd05b3865\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"faaa84ccb4711019\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"2c2ceee9a10e76b2\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"03a8778bca285784\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"0b642cba1b03f836\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"8ecfcc8522eb5bd2\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"3f56f2079b74702e\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"01f745c99abef111\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"7d0d7fcc373cb8b8\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"f241c7d8adc838de\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"7798ad3df3ab3d99\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"697d3c8bb3c2adbe\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"82aa99bad9ef0427\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"e1d1cd5022492d84\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"7bfbd07402419ec5\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"a154a6d3f4d319a8\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"561131b6ab7f5ea3\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"9304d0ecb28531b8\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"280c8d29bd7faf40\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"194ca40c707896eb\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"569e4d6ffb2c3f5a\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"5ec9e89b8d80f303\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"935950a97e9e84a2\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"6e5de5a414accdee\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"9b45aad32d17b01d\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"a685a19e89d6a947\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"962fab47782deba7\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"51e929d49c5e236b\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"552dc1182ed6d692\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"1f365e456f0e8bee\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"fc08431be32c78e3\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"e63fdfc8a015c52f\",\"/knowledge-medium/src/plugins/recents/index.js\":\"2e0119846a7de329\",\"/knowledge-medium/src/plugins/recents/target.js\":\"9099ff9015266714\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"1ac374294bac1d49\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"d806f951e5dd580c\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"1fc028d3dcce0a8c\",\"/knowledge-medium/src/plugins/references/index.js\":\"72d72b7ffce1a624\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"82454f799c21246f\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"8ce56f96024a17a5\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"1f944b8ea57ce8cb\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"2381c422bff1f8e5\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"ca5b0aa7c81fa825\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"0fc3182e534ab6c3\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"7412623ceb64f90a\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"1c8a4ed69b512e2e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"a3a6be5cb8316d74\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"6bda215f08f3e07b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"adc89d52cb54382e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"00d4ee693d6fe78e\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"2c3053d8b0cd1a7c\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"7cfcd53e4062c7d8\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"0509db6ce8b54b37\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"d7cb1df3291e706a\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"0977dd04a45c299f\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"a477651e3782bc4a\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"e3942c0658fe8f50\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"d183db8819122bbe\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"00f3fca4538502c9\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"3a2d52244d0006fa\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"6fcbc7ff947fc430\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"0351da6272b06eb2\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"b9fff2becbc5fe7e\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"c853010772e35588\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"28fc2bc7683acbf2\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"a5e456e8012a5908\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"f08b6cd8db8fa25f\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"7a12555543e8ed55\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"e8cf75790eabd526\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"29910ed67904c76b\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"cb5c851a3b7da706\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"afc74c372bbea15f\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"24eda25949773d94\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"ab23a230aeab351f\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"ee4a891392730645\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"90af032d3501ca04\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"e5825b02e2f61dc8\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"a9746878de15182b\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"106f0364f8377503\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"dc7a8d2ec8b9f22f\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"b85271348fac24fe\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"379b1a9fab6fef12\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"bb47074b475a5e6c\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"f23ca849841cd541\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"a8454339694ad253\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"141a355d4c8a1339\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"1ae5511b51eb6019\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"abe833be64e7a17f\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"139ea329e2324ace\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"2b381e60b4c44518\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"a9f0daba748cef57\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"8814ccd1963ebba3\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"0e6c6e3f0fc97ccf\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"6f0e95fcbb2ed946\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"bb3465483cbc5485\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"b87847a2ab54cd81\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"dce32ae7a28bfd0b\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"3357b19b3bb964c8\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"186270d1bbf5f751\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"cb6369cf7d2a1646\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"34d1139302222dcf\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"1fe5ae405245a242\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"c8b737186d1325f5\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"0dcb9e8fa09300e8\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"ba3001f2576b0c49\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"f62c40defa7240f3\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"b605ec7fe0b63b76\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"9aadf234cb7c5e4b\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"3d22f5b29cfaf7b9\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"f0f841b209ead026\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"c46a51a42f134834\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"cc921018cf4f61af\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"2ad6223e8cd532b0\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"5abe54fe65db841f\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"eda2fb0e1d22de69\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"ace8f9b24c3432db\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"cf1b9f5f34f0285a\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"21e4705a9907ea03\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"e5e3d2f7d489d1ec\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"6b533b11852a4f24\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"cdc7ad2212b0b9aa\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"f46119a23f1c06a3\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"8a74597b4efc4025\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"8d911bd96a457f56\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"d183d9bcc4287b2c\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"d4f60f35aebb61da\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"6e31c292242337b6\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"cf2e646cea44e386\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"1d1d5d60492e9a07\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"7857aa9d4fc75b9a\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"96574aa0adbc465c\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"d7df274e3f4e89a5\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"4c5b2c6392713fdc\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"6e9221c06cfc7a88\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"9a4afa9ded68c170\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"243fc4f6541fd662\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"dbc278e47a641be8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"8137d1e7ba50d7cd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"974bac38c60e4fa9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"86049be8f82d2e47\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"983f130167adff80\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"bf5458751428795f\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"4fe1c296fca79510\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"2a15001865291979\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"d393bec8528294a1\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"f6b47eb68f1a161b\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"8350ea428c1cd585\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"1fbf0d3ff2453408\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"d9c61a191723a047\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"52bf8072f40ea30a\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"d015fbdfe23a30d8\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"b56bcce2655a43cd\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"f8dff36a0f8ae898\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"e5bfa4f47fb15270\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"8bdb396a97c7870a\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"adb3a3325f4cbb75\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"f1c63b52ba2154af\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"0679d9f4fe9b1b60\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"6bace36b74c5843b\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"8fc998fe19830aab\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"e8d3482aa3593492\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"e97ba680214ba584\",\"/knowledge-medium/src/plugins/tables/index.js\":\"fc82b12f0e296b5c\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"0616b196d39040cb\",\"/knowledge-medium/src/plugins/tables/model.js\":\"8b0ff89042d12b1b\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"de88ed4c4c710501\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"49f0d5505c6541d4\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"953f56f9e7e27dbb\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"c2a7ebabecf876ec\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"8a26eece609c3099\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"6468ac523fe15b2b\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"c277bd780c1da921\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"b39e10b7555abddd\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"2e1061700afcb324\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"bddc8bc981b76123\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"aedb1277f955651a\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"a0b895e878b58356\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"39d2230afafe4645\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"ee2706bdf8a13555\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"9ea7ccb997f10857\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"47b88339a27b5f93\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"75982fe56b38567f\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"58f22b559eccedbf\",\"/knowledge-medium/src/plugins/todo/index.js\":\"e282e01afacffa2c\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"54e0fbc8fee0638c\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"9e3159ebd80ea08b\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"d13eec4a5b0e7dd5\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"02ec8d1e639d468e\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"8e09ee39a6d30422\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"aaaff379618f2a7c\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"46016d5584f56ca6\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"75bf7b67c18f06dd\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"e793d3b8c470142c\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"64b1deff9e6c392f\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"ec06519206ac31c6\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"4fc7f4de16f97d00\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"fed5ae662a023f5d\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"ca1e432c2b6ca805\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"8a8cb98f481e8b97\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"f8244600e432d7e2\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"7aa39e3c79fc45fc\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"9a7ff621195e12a4\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"09e61e52d2ab3d19\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"3670ebd34030004b\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"15217f56ecb29c7b\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"2c06d475c75758dc\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"d777e41deac2c057\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"800307b3820e0937\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"07aa17c4e27754da\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"6beba3fee569b166\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"dddf834753750785\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"96c0639e3ae028b7\",\"/knowledge-medium/src/registerServiceWorker.js\":\"97605d6bb02607e9\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"df0ad362f08743a7\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"0878bd7583009256\",\"/knowledge-medium/src/services/authStorage.js\":\"c3b797505be1e2d5\",\"/knowledge-medium/src/services/powersync.js\":\"09d07a1d3e9ba177\",\"/knowledge-medium/src/services/supabase.js\":\"effed96cd824989b\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"a6e697053a78c981\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"f5d4d5295199f68c\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"c531a59c61cbce17\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"929b983ccd21a864\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"ff5ed7797fc34522\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"5309496888381f6e\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"4810366d6eef098c\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"0ba3ce6dc6331f44\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"691f3c6157aba7bd\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"97328635fd643c97\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"578690ac48c5870e\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"af44adfe54a3bd3b\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"a31525067b7de3cc\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"9dc13e447cf31125\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"9e1d8ca69a0ffc5c\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"09924d5af2c8d274\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"ae8e5583fe67d687\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"32d411ef43a14ed5\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"54690dbe7d56890c\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"2ac4517d6f563429\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"217903218e4a65a1\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"fd711c6b68bc79a9\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"26725adefa68f09b\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"529ebaad5f7f9fec\",\"/knowledge-medium/src/shortcuts/types.js\":\"7ba7400dcfcbf247\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"6c855edf3cc89f02\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"3456596973ab2c7f\",\"/knowledge-medium/src/shortcuts/utils.js\":\"0bfb782a38db49ed\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"28c246d8d93a46fb\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"1809cd5bf1eaf4d0\",\"/knowledge-medium/src/sync/byteTransform.js\":\"f3e30ae57b14b836\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"ed54e888a9b1625a\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"7a088d273faae7ef\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"7473fa2ccdfbe9fe\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"5ffdebe7a988bff8\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"251d40d31a91ff4b\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"507e6d3dbd6eaab7\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"37fd399e0b769ccc\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"004110941f91f017\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"07d77fad3233607d\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"c5b90c55dfa342de\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"013149eaa6f63060\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"581692f2e90b138e\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"d96c0289c348b3af\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"4b0858ca5cb2effd\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"3d9f7cb298854449\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"a7fb8ad679eebebc\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"3b7fc8c1e5fda5c0\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"656f6a0a13d61f84\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"ee0547ea6ac3cf1f\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"0da14fd8eee679f4\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"58a9c2e4c5dd1b7b\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"9461841fef99aac0\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"3827bd82d41b89d8\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"888d837e766c1cf4\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"17daa9592e25666a\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"a83fb2d1f647bd31\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"94b0bcef9f7ffdc4\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"f89d7cce8024115a\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"a9feeb237d080347\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"b4475558aeabb0d7\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"abd14b70bdf2455e\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"512c6626435df0c0\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"7fc50ed399ff83d5\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"804635c6d7aa16e1\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"2a1d03fe2b0b56b9\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"ad131597dc9201ec\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"b21fc2224aa34405\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"dec96e726a904b4b\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"73137089ef38c0b7\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"268b156213dff763\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"2aae0d977c4aae7c\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"a2c16412cc81a880\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"41e25512864543f6\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"7e93cbfd08e4cebb\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"4c4a0c52cbfbf832\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"398d396eac9d79f3\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"0768f6710de35dff\",\"/knowledge-medium/src/sync/transform.js\":\"d40dafe66ac913c1\",\"/knowledge-medium/src/themeBootDefaults.js\":\"8dcf79f16f40bb5d\",\"/knowledge-medium/src/types.js\":\"f6e93c8a4dad1de6\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"683e2005fee22bad\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"0b286f4db8e4f7d9\",\"/knowledge-medium/src/utils/array.js\":\"1dbba1f4017f1d38\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"967b21d9ad1627fe\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"ba91cd2f31e88e91\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"78a95d695b3d64a9\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"bad07bf6e4427a94\",\"/knowledge-medium/src/utils/callbackSet.js\":\"00dbdebaf9ab3374\",\"/knowledge-medium/src/utils/clientId.js\":\"5e3fbde91d9ebb04\",\"/knowledge-medium/src/utils/codemirror.js\":\"f2d1c95e01cab2eb\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"96de621a56491c5a\",\"/knowledge-medium/src/utils/copy.js\":\"d3e7e72389f8b299\",\"/knowledge-medium/src/utils/dailyPage.js\":\"9c91cf99910831c8\",\"/knowledge-medium/src/utils/dbForensics.js\":\"05e939a04f10adc7\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"b79fc7fa3ef7f883\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"11be907b1859466b\",\"/knowledge-medium/src/utils/dialogs.js\":\"1bb2534aef18a947\",\"/knowledge-medium/src/utils/dom.js\":\"7349367721131f10\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"2aa430dce932577c\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"17c7d1badacd37da\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"7d93109c52579873\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"d53f0aea58b8e99f\",\"/knowledge-medium/src/utils/flipSlide.js\":\"baffe304ae166fb8\",\"/knowledge-medium/src/utils/fnv1a.js\":\"91708054781063de\",\"/knowledge-medium/src/utils/formatBytes.js\":\"7d2cb7782f29e808\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"a75e394d71c21fef\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"a9947e9e5f631311\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"891555ad4168a48a\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"b671fa04cd7b6ecd\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"d24072a9a04f67c9\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"eec724b22927cf72\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"4c257e5b7ffd4e6b\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"34c91cb70724bde7\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"335f62116e902286\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"455e5efac64fbe1f\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"bc0a51ad3b47b70b\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"52e1293ac5b39f71\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"f3bae1a8439f5964\",\"/knowledge-medium/src/utils/markdownParser.js\":\"587ff36f3a1b768a\",\"/knowledge-medium/src/utils/memoize.js\":\"b1287b1e18e16725\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"fd43deb81481606e\",\"/knowledge-medium/src/utils/nameList.js\":\"a7c56dd9c43ede8b\",\"/knowledge-medium/src/utils/navigation.js\":\"1bfbb97fb0d4a697\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"8c7bc7370a8fb2ab\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"1175ecca62c59b6e\",\"/knowledge-medium/src/utils/panelClearance.js\":\"26ffe0b3bda4b983\",\"/knowledge-medium/src/utils/panelHistory.js\":\"e83a2b60cab30930\",\"/knowledge-medium/src/utils/panelLanes.js\":\"5afc81e7567a892d\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"ab3efa2298a3e5a0\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"38a731fa4fe98161\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"b0b4c62f682c519e\",\"/knowledge-medium/src/utils/platform.js\":\"ea03e691f2e5da0a\",\"/knowledge-medium/src/utils/pluralize.js\":\"1d92c2a55fa59359\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"fd0ce4c3557ef061\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"d54681602d5c1fae\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"9ff9801b3ad7b3ca\",\"/knowledge-medium/src/utils/react.js\":\"dd57040ab42c6fb2\",\"/knowledge-medium/src/utils/relativeDate.js\":\"76c3f898779c1c2b\",\"/knowledge-medium/src/utils/relativeTime.js\":\"ac83e22185137a08\",\"/knowledge-medium/src/utils/renderScope.js\":\"f84908dcad00673f\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"c24360cd7de6589a\",\"/knowledge-medium/src/utils/routing.js\":\"85c4018a4a24b37e\",\"/knowledge-medium/src/utils/safeMode.js\":\"8bce206274cb9f0a\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"719cb19e31be2d76\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"d945ad701e7e9146\",\"/knowledge-medium/src/utils/selection.js\":\"682bae8ae8ea1683\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"3257c241fbd17fda\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"33b9817342ecbb1d\",\"/knowledge-medium/src/utils/state.js\":\"2e70c7acbe141e4b\",\"/knowledge-medium/src/utils/string.js\":\"b6f17da17133f294\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"b3a112ec3c547678\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"498bbcc3b08188da\",\"/knowledge-medium/src/utils/toast.js\":\"567273d1e21bb5dc\",\"/knowledge-medium/src/utils/toggleStore.js\":\"596d1b8a817627b2\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"1750af37cfc001bd\",\"/knowledge-medium/src/utils/userActivity.js\":\"a8183c5b6786763c\",\"/knowledge-medium/src/utils/viewTransition.js\":\"ff881f47d55c6e40\",\"/knowledge-medium/src/utils/viewport.js\":\"5f5c5a868a8a91d3\",\"/knowledge-medium/src/utils/webLock.js\":\"a5a3078a094097d0\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"ade67f8db072781d\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"cd0a2a75a19d8fa3\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"311c8164acbeed3b\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"fec6888b533db375\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"5d96a145740c15ef\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"9610ae663d42d8e7\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"d00cbc60217e7baa\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"d45f9af322ece477\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"61081e9d48a3c145\",\"/knowledge-medium/src/vendor/react-dom.js\":\"bd5a38b0c8b6f104\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"fd510665f44b0c21\",\"/knowledge-medium/src/vendor/react.js\":\"3f2a2a2410e39a49\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

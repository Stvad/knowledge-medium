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
		buildId: "c9df60da4bf7-6f85840a",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"e1af7f391cff8e15\",\"/knowledge-medium/index.html\":\"e1af7f391cff8e15\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"7599f0088f3bc2bc\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-B-qi3z0T.js\":\"26db05024da5778d\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"246783a2f3517ff0\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CTE0F5Sm.js\":\"c46e2487bcff1b7b\",\"/knowledge-medium/chunks/FacadeVFS-Cn-BW_9q.js\":\"bdfad5ce255df448\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Cd4B_zoP.js\":\"8997c44043276b0c\",\"/knowledge-medium/chunks/MemoryVFS-D68O8biC.js\":\"18a8071e2ee1726e\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-D8jHSDeW.js\":\"01368a95115a90c0\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BX8PiPPK.js\":\"19e36fa36b47a412\",\"/knowledge-medium/chunks/Preview-B7DfayGI.js\":\"dedc2a9eadde5f5b\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DihqHVFb.js\":\"25b1373267df083d\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-DZ2PEGVb.js\":\"7429f5c1780e4ecb\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-Bit0UbNs.js\":\"84387f28f2d94d88\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-BfWiYCve.js\":\"aa3b9a44a54b8909\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-63Nk3za-.js\":\"bdba35a6fd527643\",\"/knowledge-medium/chunks/react-BCfTL4TB.js\":\"b2876f1d02c1692c\",\"/knowledge-medium/chunks/react-BdJwcmUJ.js\":\"2a935fa330ae7c08\",\"/knowledge-medium/chunks/react-C7HUi7BT.js\":\"1c731ba1d2554c13\",\"/knowledge-medium/chunks/react-CP407fZI.js\":\"4374d0047b37f167\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-EOw9qROE.js\":\"aca54abb001c6b06\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Sg_rqxWQ.js\":\"1295f4b2dfed80fb\",\"/knowledge-medium/chunks/react-dom-server.edge.production-PasbjOGP.js\":\"468ec0db284fcb9b\",\"/knowledge-medium/chunks/react-lU9TPQZR.js\":\"7fd4318c71f67858\",\"/knowledge-medium/chunks/react-r1IpHwk1.js\":\"c14e703812635d66\",\"/knowledge-medium/chunks/react-yDESOB73.js\":\"e3f8006bec4473f8\",\"/knowledge-medium/chunks/server.browser-Bn116VqZ.js\":\"cbf740b11fd10294\",\"/knowledge-medium/chunks/textarea-06SPABH5.js\":\"ebabade494d49022\",\"/knowledge-medium/chunks/ui-BQFbQWFk.js\":\"cc41f839c88aa9bb\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"ea6a4b431ea65b55\",\"/knowledge-medium/src/appUpdate.js\":\"dce751aceabda5f3\",\"/knowledge-medium/src/appVersion.js\":\"c98c347dc145a7a5\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"a49592190372251c\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"c5bc9ee1ff879448\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"4d5a82d7b5b7301e\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"b4af11499327377c\",\"/knowledge-medium/src/components/BlockComponent.js\":\"5d5f60e4e1a5e21c\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"1b705b2d3191f341\",\"/knowledge-medium/src/components/BlockEditor.js\":\"904f85378a18d9c6\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"476c1adb693ad7e5\",\"/knowledge-medium/src/components/BlockProperties.js\":\"bed98d4496171ce8\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"09d09e9497929521\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"73b730a61e13f394\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"bbea784b3e4922b3\",\"/knowledge-medium/src/components/DividerHandle.js\":\"dafe70bc468f76b4\",\"/knowledge-medium/src/components/DraftEditor.js\":\"aa92f817434ccb78\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"e3ba55d603506c74\",\"/knowledge-medium/src/components/GutterPill.js\":\"6bb07234397ab502\",\"/knowledge-medium/src/components/Header.js\":\"fae8f26a22925220\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"ce72bf0a5a0d9950\",\"/knowledge-medium/src/components/Login.js\":\"5989142c277a564c\",\"/knowledge-medium/src/components/SourceReview.js\":\"9148f2fbbd70597b\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"08cacd984e3978bf\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"278fac35dab0cf8d\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"a6198d102486eb52\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"40c39087609a58e0\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"b6d04cbb0792bf48\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"f2e2b2b9da1a9830\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"882443a9f3de9746\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"4f26c28ee705d041\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"e4e7770faf374fe1\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"9d6d73f919167279\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"c60f506eeb506292\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"0342d5526325376f\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"e95b80e392496486\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"f34a4cfd57fcbeb3\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"d8b338f7492d9701\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"434a6db2dd4b50e3\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"106ffdf11d47057c\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"b7168097307bbb4c\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"88e90d245a46c3fc\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"d55809dfe7a2afb7\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"92a6bc111eb09732\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"88462ba7a76778bb\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"d5608b57c628ea95\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"172ccf96ea7e035f\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"8b2adbdb1663e3c6\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"94160113a7ff58a5\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"eb075168b3a06f89\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"d104da64e3c3a529\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"e3febfe431bf016c\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"66543b5054b1223f\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"652c3bb87dc40a5f\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"44e968349f386187\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"fe82036e8d2721a1\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"da61cc9fab7193dc\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"800ade028603d8ff\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"56ab9ec7c846a7d5\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"780fb4894e9115ee\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"0ac080a321de7a6e\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"beb8bf865b4641c8\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"03a64a11f5ac32aa\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"97abbbd3b7352459\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"9166385e66479c60\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"6a2ae070419a6da1\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"2f368bd9c68ffa10\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"2f39e7070202d0aa\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"b9aa1161b1d37718\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"d073c911b89cc88f\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"ab55dc5458859c8e\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"a26173dbeca5ce2c\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"f4f51203a51482b3\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"cbfffc978451c8f8\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"92b3013059c125ee\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4b105336f0ae101c\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"566bd17319987e4f\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"3d197910026af0b6\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"0f1e3a8dcf46d374\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"a64f02dc7a9d92ad\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"fa009903d385730e\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"2e6dedfdb2aa0ae9\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"9a08f6f5f1821ed1\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"22c443de0849c9f5\",\"/knowledge-medium/src/components/ui/button.js\":\"4c83b6c280da96ee\",\"/knowledge-medium/src/components/ui/card.js\":\"667c9ae6d240f12f\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"c2481d264ad2d67c\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"8427e5418fd55508\",\"/knowledge-medium/src/components/ui/command.js\":\"f56d82870fea2da1\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"8d84f87938b5ac19\",\"/knowledge-medium/src/components/ui/dialog.js\":\"345bc8e31a966d19\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"6ecf422f4176eb8f\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"5613864d69c8a0f5\",\"/knowledge-medium/src/components/ui/index.js\":\"eca997fe08d485c9\",\"/knowledge-medium/src/components/ui/input.js\":\"e801a58c952488b2\",\"/knowledge-medium/src/components/ui/kbd.js\":\"d6cd3ca307773743\",\"/knowledge-medium/src/components/ui/label.js\":\"57f610080ee4756d\",\"/knowledge-medium/src/components/ui/textarea.js\":\"e70fba903882e53b\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"b4b498a910682a88\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"9b02f0051d043a0b\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"699390598be4078d\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"590d21dce661e3d7\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"5bf556b81cf2b1c9\",\"/knowledge-medium/src/components/util/error.js\":\"fcb7ec86d9a6a72e\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"ce703ea23fe51d71\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"eac33c103cea186e\",\"/knowledge-medium/src/components/util/suspense.js\":\"87307b682684026f\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"37b5dd0e839810bc\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"9633dc18e919f519\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"ce123e97dad906fb\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"9cef4af01a2df116\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"57981895335ff50a\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"96e660c739de50a3\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"ae7898068d9ddef8\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"8ae555c111cc6245\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"a6ba0018acb4d1cc\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"63d603c0d4ae82ae\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"ff9f621ae4a2a09a\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"f2902bde9ff28b2e\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"f23b5ca7d729b5e3\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"110a3a4473f5e392\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"4163f0ac6bd195fc\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"16e005c27e09982a\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"47eabcc23dba9c80\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"28b4c09d46b7541c\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"9c2265b96afcdd8f\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"ba4bbb593bd00e6c\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"d15976801e8c619b\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"59791ee28f59a6ba\",\"/knowledge-medium/src/context/block.js\":\"ecb0ec097136894d\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"6bb265b74ce05acb\",\"/knowledge-medium/src/context/panelControls.js\":\"60e9de9a28456c4f\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"d11d2ad8563f37c6\",\"/knowledge-medium/src/context/repo.js\":\"f35ab8eda9c91fa6\",\"/knowledge-medium/src/data/aliasClaim.js\":\"a2c7686014ba82d4\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"43aab291804a3cd8\",\"/knowledge-medium/src/data/api/blockData.js\":\"5e8edd86fb28f630\",\"/knowledge-medium/src/data/api/blockType.js\":\"37ae1e11c925775f\",\"/knowledge-medium/src/data/api/changeScope.js\":\"e429957e97192636\",\"/knowledge-medium/src/data/api/codecs.js\":\"dd122a06967c40ec\",\"/knowledge-medium/src/data/api/derivedData.js\":\"013dc50da97c861c\",\"/knowledge-medium/src/data/api/errors.js\":\"2405e01e035e114d\",\"/knowledge-medium/src/data/api/events.js\":\"0da652d7195f31e7\",\"/knowledge-medium/src/data/api/handle.js\":\"9b53920ac9cf3224\",\"/knowledge-medium/src/data/api/index.js\":\"3ef032418e445ff3\",\"/knowledge-medium/src/data/api/mutator.js\":\"898b99238932e930\",\"/knowledge-medium/src/data/api/processor.js\":\"91780543f51dfb3b\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"579ed273eaba064a\",\"/knowledge-medium/src/data/api/query.js\":\"53c3df65af860d44\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"818d2ebfbeee26cf\",\"/knowledge-medium/src/data/api/schema.js\":\"9b53920ac9cf3224\",\"/knowledge-medium/src/data/api/tx.js\":\"9b53920ac9cf3224\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"112840f493faf21f\",\"/knowledge-medium/src/data/api/user.js\":\"3095b61904c9c503\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"05f36e438dac614e\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"d00393653a9626f2\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"fd78d428b47a2ee1\",\"/knowledge-medium/src/data/block.js\":\"bb0f58e9c82ce406\",\"/knowledge-medium/src/data/blockCache.js\":\"428b167df1607d3e\",\"/knowledge-medium/src/data/blockId.js\":\"c332b4709eb7a7e2\",\"/knowledge-medium/src/data/blockLiveness.js\":\"585988df6b3fa05c\",\"/knowledge-medium/src/data/blockMerge.js\":\"cb5f2b16f2d78634\",\"/knowledge-medium/src/data/blockSchema.js\":\"bd660f1e60c38f0c\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"32c039c8b170424b\",\"/knowledge-medium/src/data/blockTypes.js\":\"4dfcb6904d54bfff\",\"/knowledge-medium/src/data/childrenView.js\":\"2b7f8fdb6c2bac74\",\"/knowledge-medium/src/data/clientContext.js\":\"ac9c13ea1b4e30e7\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"e5e90bf162910e8c\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"ab8292c06305f0bf\",\"/knowledge-medium/src/data/derivedIds.js\":\"7b00150065bd01fe\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"caff0f1129ecfc4c\",\"/knowledge-medium/src/data/facetBridge.js\":\"ad92d12762e952c3\",\"/knowledge-medium/src/data/facets.js\":\"7f00fecccde4cc0d\",\"/knowledge-medium/src/data/globalState.js\":\"d0163eac89aa1e0a\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"8ccda25b4b4b5c9f\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"0c8a4bc29a147106\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"a1d45c5c2729546c\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"a38bc8ba153dcbe0\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"c6cbfe54bc3bfc0d\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"0a187585d0cad76d\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"4cd85a7edb93ec70\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"a396ad84ea82eba1\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"65203c30064b5627\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"f14d87cfaa525a0d\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"c22389a8800754dd\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"1be3a1a9cd35397f\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"f6d0cba0e00d9038\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"9b1a1ef64ad775a2\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"78669e36217b0707\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"a42eb4e0bdbc2a20\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"525925d653fdd13e\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"4ae61501c7939c6f\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"5822e712626e9ca6\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"ed71afe08a504777\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"3b422c48f70922ee\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"6ce37f4bc089f1dd\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"27fcbbe7ee348e70\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"dcfc520810199101\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"787ac8050b5bdae7\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"e724beee86a3d1a0\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"cfdb8aeac24d781f\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"f8d48aea3c4a4c45\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"dd8ba6e0d7b7dc58\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"51725d08652cc1fe\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"cf547edc8bb1555d\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"01a87ceeeb5bcff4\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"87b1e9b2ab5e5f3f\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"c5b216de33de103a\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"2a68c7238c3e24dc\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"9e9b67e91c043ef4\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"2e9fed17a19a3651\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"76b4c76f854d2d71\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"af15b8cf4141f291\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"6c841e84237cc336\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"2e7e418b43f9ff56\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"fafde0668e6c8b4d\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"733027086a047ec7\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"ddf167f1b0b64d0e\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"ff95badf7edd0889\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"933f08ccecdd88aa\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"3753794806c6c961\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"dc24185d33ad6526\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"bd7a92dd71f9cb5b\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"eba38af1674d168d\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"45efa629bb4ec88c\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"713f2d2e716121ae\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"a00646dfdf5cf5de\",\"/knowledge-medium/src/data/invalidation.js\":\"ebbc4d8ad1e77035\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"49b2de50641b79f3\",\"/knowledge-medium/src/data/kernelPage.js\":\"cc9783be0dba7d87\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"fb45a8ad64c8e555\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"34fc19affb7aa558\",\"/knowledge-medium/src/data/localDbStorage.js\":\"7493ecdae08bafd1\",\"/knowledge-medium/src/data/localDbVfs.js\":\"7792756a2b0a4d0d\",\"/knowledge-medium/src/data/localSchema.js\":\"d04ad2df21e0c5b7\",\"/knowledge-medium/src/data/maintenance.js\":\"51f251bb82fece0e\",\"/knowledge-medium/src/data/mergeProperties.js\":\"1b7785e9308953e7\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"bba36910d6ebc58c\",\"/knowledge-medium/src/data/migrationsPage.js\":\"c830a3f6819b0c13\",\"/knowledge-medium/src/data/mutators.js\":\"e76ab5119ba19590\",\"/knowledge-medium/src/data/openEditorState.js\":\"26272183e70a373d\",\"/knowledge-medium/src/data/orderKey.js\":\"e4ac7bf865f2f848\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"0351b3748dae5edc\",\"/knowledge-medium/src/data/outlineSurface.js\":\"7c0d54223e91c3d7\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"b7f44e78cfb023fa\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"311063787aeb6dca\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"adbe4d5bb68e1c5d\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"68b9a8c2959443f3\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"2cc9f0f549d30cfa\",\"/knowledge-medium/src/data/properties.js\":\"be136b0b71317d11\",\"/knowledge-medium/src/data/propertiesPage.js\":\"638096a3852f7add\",\"/knowledge-medium/src/data/propertyChildren.js\":\"09666ba151a8fa1b\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"84df16b9dcaddda0\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"301b763edb6394c8\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"9962bdd99555a84f\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"862f99730ce9a060\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"18957d0a0b07f378\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"147e7332322d01b9\",\"/knowledge-medium/src/data/propertySeeds.js\":\"4dc7be0c08842e88\",\"/knowledge-medium/src/data/recentsPage.js\":\"5a2ef1148952715a\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"49cd340ddd251dec\",\"/knowledge-medium/src/data/referenceBlock.js\":\"bdb55bdbeb41f1fb\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"7bca2f813c57ce41\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"58829f2f59ea4499\",\"/knowledge-medium/src/data/repo.js\":\"1149c5a63572447e\",\"/knowledge-medium/src/data/repoProvider.js\":\"5890a3e9786b0deb\",\"/knowledge-medium/src/data/rowProperty.js\":\"3cac587b9e039987\",\"/knowledge-medium/src/data/searchFilter.js\":\"ea0b61736d6d80cc\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"0ea9c9da809b0803\",\"/knowledge-medium/src/data/stateBlocks.js\":\"ce687f38670615c2\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"38a3932245abec99\",\"/knowledge-medium/src/data/structuralInsert.js\":\"a9328bb3ec3211cb\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"f65a49df40366804\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"11892cb89b9f4733\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"f18bbde4824b550a\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"a1ca460ea71d5fe6\",\"/knowledge-medium/src/data/targets.js\":\"87fd62310940444b\",\"/knowledge-medium/src/data/typeColors.js\":\"30a9fd0767a18a98\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"5946db3685e07505\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"1c2a054f6efc76be\",\"/knowledge-medium/src/data/typeExtraction.js\":\"04765e98749d084a\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"2368fabdc691f9c0\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"952cb87ef21c638b\",\"/knowledge-medium/src/data/typeSeeds.js\":\"9e3375150e9d0375\",\"/knowledge-medium/src/data/typeTagger.js\":\"d04e5d9b4b8f66f8\",\"/knowledge-medium/src/data/typedRecords.js\":\"244e8d78edd89a98\",\"/knowledge-medium/src/data/typesPage.js\":\"8a70efc0ce1d8101\",\"/knowledge-medium/src/data/userPrefs.js\":\"654e930e5d513c81\",\"/knowledge-medium/src/data/userSchemasService.js\":\"db177b43a6abba16\",\"/knowledge-medium/src/data/userTypesService.js\":\"25ae47b869a922d7\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"7ba18e71c51ab684\",\"/knowledge-medium/src/data/visibleChildren.js\":\"1b04a5525a71a40c\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"73d64a7a02aba873\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"55b490a4b79cc1eb\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"3cf5ffaf5adae493\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"278642141fab25b2\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"a93d828daa656ef9\",\"/knowledge-medium/src/data/workspaces.js\":\"f81692674c9e52f3\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"d94b070a17c5eddb\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"224f4aac5f35d75a\",\"/knowledge-medium/src/editor/atTrigger.js\":\"16abc7b6d8228a71\",\"/knowledge-medium/src/editor/autocomplete.js\":\"b55bc7633e29eddc\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"a65d6bd10ae1200e\",\"/knowledge-medium/src/editor/contentFlush.js\":\"9a5d8023effaa11b\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"6e4d0867a825a9c4\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"318cd7b8cc660e0b\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"f78c7d3b3cf81d04\",\"/knowledge-medium/src/editor/insertImage.js\":\"df904490508dea4c\",\"/knowledge-medium/src/editor/openReference.js\":\"751dcbbda3e2384d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"2ae856402ceb7db6\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"1e58a66f99b0b7c4\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"b128867c36eef204\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"5cea91deeb058002\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"5fccb159e02f25ba\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"9a6691f3d31d6e03\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"0841015a13b31544\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"b53173ad9e4019db\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"ae928b5f12813310\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"28013381b9c995da\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"b73249229e33d065\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"5b5af00a146393ac\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"221a8d3f12983d3e\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"73dcde2720f05185\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"9654f6afb06940cf\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"d3d1ac7f0a8e5caf\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"da9dfa665ef86cc5\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"248e15c771f3c446\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"d147db2bb2712377\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"9c93400ae1a4423b\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"65d32e9a70251a0d\",\"/knowledge-medium/src/extensions/core.js\":\"f9465d0ef92a27d5\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"df9cad318695981f\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"3a5dcc6bf2157d79\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"52b0187e1406f64f\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"14c4cbc3e773a900\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"2f8cd30e33b1f00d\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"afaca9b8dfd6516d\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"c0d8b1f947bb2e24\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"3f5751e5b97922a4\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"6f5361d7f4ee2e47\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"2e5f61d20f22efcd\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"3353d822ed5c432d\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"8ef3482c07fae9cb\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"bcf47dd4ef6b89ed\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"ed18809a94b6df5a\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"67156ac7200b3b06\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"3c08814faa388604\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"d47c62e8b1750b0c\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"b0e6109944541057\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"c539383ff37a4f27\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"5c6f991b29344cc4\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"c20dd3990661813a\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"d2e3d1c797187dfe\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"54638e5339fb3181\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"17eb8a989a449849\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"065416f9ee56e685\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"356ad9e2feb3c37f\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"add028a2291c4a0e\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"0cb02b12f3aa3500\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"e78e4adebb0d4fb6\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"a00bf145039d0b5f\",\"/knowledge-medium/src/facets/facet.js\":\"c467c3be78fbd3b0\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"01d9ad0bc5a177ae\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"74aac186cb5b193a\",\"/knowledge-medium/src/facets/togglable.js\":\"98ad9715996178a7\",\"/knowledge-medium/src/facets/variantFacet.js\":\"8f13eef7d1057c4d\",\"/knowledge-medium/src/facets/verbFacet.js\":\"099aefcc58bf2fbc\",\"/knowledge-medium/src/hooks/block.js\":\"c60d6b7566466606\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"94a221f7f6751778\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"b20db9a9d612db46\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"0ea8739900903d4d\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"b16e350466c779ee\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"03795d05387b6e4e\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"da2e68a6da057ddd\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"3d63c191d0228b33\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"8bc7d674d68f7d75\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"b2704ef45f30638c\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"5279a30bf68f3729\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"d37c953e50515880\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"a0e75d43bb82e05d\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"1061353d4133f454\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"8a62a946ca0b4d9b\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"4515be51b1be2295\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"2deee851c1fb6ae8\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"558d75936e117cd2\",\"/knowledge-medium/src/lib/utils.js\":\"34407931d9e5abb0\",\"/knowledge-medium/src/main.js\":\"b2b78ef0fbb35ebe\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"a032244d5698322b\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"892f46472997c37c\",\"/knowledge-medium/src/markdown/context.js\":\"0c1e282ea32c69a1\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"40a6b0b94b21685c\",\"/knowledge-medium/src/markdown/extensions.js\":\"46070818578b8aaa\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"82b79431cdd87fa2\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"b94ab92fe9bf9c9b\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"08505008b61b2a8f\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"bffd3056bc1991b9\",\"/knowledge-medium/src/minimal-editor.js\":\"cc95b5ec71d034f1\",\"/knowledge-medium/src/paste/armedCut.js\":\"5bb74447481671df\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"59971c4f466f4d33\",\"/knowledge-medium/src/paste/clipboard.js\":\"e2f4de6ad0ad7513\",\"/knowledge-medium/src/paste/decision.js\":\"7f288e34b174e2b4\",\"/knowledge-medium/src/paste/operations.js\":\"ce47be262cd80202\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"3daeb2e2332d2430\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"2e1f02008e716383\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"2a18fd02305e9bc3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"8b099b2e7df7ef1a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"1d8b74e75c16479f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"4ffeeba4868dc0db\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"08ff5bac98eac4be\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"5b75e716835a895a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"fe6e4c8146dda997\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"681317778add1cdb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"936cad3c3db4e03c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"703d1f5c26506035\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"e1d4338af9f05c8d\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"32be1fd8fa3c5d12\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"2ef408bcd8e952d5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"4fc488d0f9c965f5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"8219d0596fe237e6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"088d89de9ea50eca\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"86a00c5424656e49\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"47ab932ad80609ba\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"5a4a43760991ecde\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"d298dd48dd429663\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"2a9a65d6532bc7d9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"96bd97f949ed4e58\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"5995b3db76494a97\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"dde4484c36977d2f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"f387749fde3e5106\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"409e2f3362e67b2b\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"b5e33f147ce9a0cb\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"7a4cd3fd8b5b7d79\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"e7376ab67fdd26f7\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"a4068032c39087a8\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"d051ffc634809456\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"230421f563b4b3d1\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"bce20ac27e5406e5\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"5a283bb10232458f\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"9388e64321554023\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"689123abb0d98594\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"521b3aa1375e2c1a\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"c9119408432250f1\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"038e1ab4308e8899\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"ddbb676cb131bc4d\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"d5695b7cae14bee8\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"9ccabffa81348af3\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"4adefb85e747c38e\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a62cba14243556ac\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"1af826497f6f6d04\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"f808ceaa724af94f\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"1c67d38565ac7e8b\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"1efec8df19de9721\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"62083fec2cae6e24\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"745c802849ab9e42\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"c0b63e3c5701868d\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"d3dc33ff4dc148f0\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"0840d1e057eb9d94\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"f25a8923b4e144e4\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"e74f08c85c098730\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"24b740d0bbee8330\",\"/knowledge-medium/src/plugins/alias/index.js\":\"34dfa329c4cae14d\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"9fc8c7fa6c7e14ec\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"47366e3d518a76f1\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"59660290205bc01d\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"fa5041eb87a20210\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"6e312df970287d4e\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"2dd71f01598b6d55\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"fd4bf26ae4fe0a11\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"002b915fbadc325c\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"6ae9c658166c283a\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"98d2026791982ec3\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"6a410005059a7b63\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"7f468e5af0dc64eb\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"a584c5a4c70db89c\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"fcc8b4ed38bc0d0d\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"82ea6658e91937af\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"ad90edf29739531e\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"b3fce8091c9d7bf3\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"cc1ed8011debd05b\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"3320f29b5edf248a\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"11cfd5e91699d2d9\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"a21a8f50208fb6f4\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"8bcbf7f49c172f8a\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"01005f3abadac03c\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"3a3b1432ca56f2d7\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"f3058f7298b34d99\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"389a3b3c4ad87b40\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"df91597d59a9bb99\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"b68b023a9a8d7ae4\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"dd54b2c12a2fcc53\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"2dc705cd2423deba\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"20e3faf2e1d56e0f\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"b70c4c0f8418c5a2\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"1ac74e41a1131d0b\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"43cb18d36beedbc6\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"fc4eb118ea0c24e6\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"68a25ac59a371640\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"f86574f92bf90aef\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"847a056abd21b27c\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"a84ae068de60becb\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"a4bd889b2a699a0e\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"8f22a7cdd12e3db3\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"f3d7c53cc4663c6a\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"59b3c1681f3f0160\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"dbe4a3b69195868d\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"3f05a585349b47a9\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"dde0d97b690a89ff\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"77911de3cb28a970\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"a9d736f624071e89\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"570e5cf57efb0f2a\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"6f68e1ce3107ff80\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"26d1bcf1c89b1048\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"9439fab6c4f3d4b9\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"fddd91f3e2d91f12\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"b59f6dccbe4aa3bc\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"4dc1423ea57c4148\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"2a240a6ca527d853\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"8ee3a1a5f9bb48f6\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"f66a523ad018c574\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"e23393ccf05fc7d8\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"0365b944341b0873\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"b40a74f1119e7c3f\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"05a06c1e0801ac78\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"c956587042ba5cbb\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"b326a8bfd5e79a49\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"778c06705b43e393\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"278a53f7f3e82a46\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"9de7f339ec7c37ab\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"0f2f7c6b9c2e8e58\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"ec841758465248c0\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"96368c4e79132624\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"1b78b444f665856c\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"1619e424bec5db7e\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"6cb1e10d52f0171c\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"7eb0f224db53fa60\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"b2b23546c0389364\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"eb16619370feb62d\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"b606bc831e8004e3\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"14172e320b84b7b8\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"d31421bc1f97ef58\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"ae11a51375288d45\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"80f96fcf3c5b330d\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"2adbdc96069c6bd0\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"b62cdaf3144f3f45\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"9db2f6f8db139b6f\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"2fcac10850e0e1fb\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"c794f6a0ac908944\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"3ca9d064cc2d2224\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f3ada5ad7ed648b2\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"a7653c59f4e7a6b0\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"e1ead87e8269e04c\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"36e86caa7805cae4\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"837cecda937c119e\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"04cf57f2a91fcc0f\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"08fffaf9d8535315\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"5d954f8e3b3a0d5f\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"96316ac45ebb6f7b\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"2e028c9e6886f721\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"6e5f0fbd4a9de9fc\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"692d00c744772014\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"80cc469517bbbf1f\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"636a8306f264b36d\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"5d03a327ce7c968d\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"c7ed30ebffa1bf48\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"31158ac85270c813\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"6fb29785a1108578\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"9dd02b003b2c7947\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"968a57c3f7418d9d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"e8ae9ea0800a62bc\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"a3ca3ea29a68280a\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"ade75f67bc63820f\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"1f34574af739a201\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"b468bcf74c023a23\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"8ab204e23f5e76b4\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"5999fab37ad92a54\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"9b91d897ca49c43a\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"a377ba1df1cc55f8\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"866b3c2bb23000f8\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"f2de12bc4b2293f3\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"f0af768bdccc7b66\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"2c92b39a679cd0b2\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"5744088fcfa0fa68\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"d9da97ea24aac82c\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"3f8e1f59bfe1a75d\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"795c7d17d1bfd0ce\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"6c4c1371de991c2c\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"c4a0fbaffd96c8db\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"0727316e814d36fe\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"d75f1bbbdc53207f\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"6a0b431c24a7d8b2\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"49edb8c9b7cc6c90\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"cc88025e36176439\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"12f57dbbaf84946b\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"c01fffa29b987ef3\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"4d92df1acda17209\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"65aee8d5c032285f\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"4d103bc53473efbf\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"727642c8021a767d\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"c153db8ed4204b91\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"8357a6312b5b6e03\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"7e4d56ac3e6026a2\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"868640e9638e0419\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"764a772718cfba2e\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"404f1d40b390392e\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"3233ac2c687ce373\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"7e0adbb6b3952050\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0280047b14a872d4\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"c7dfe7545e85a7d8\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"f6b12dd09a4b2b25\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"29a7addb300585b3\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"6375c910cdba805e\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"b6b07c54568ba655\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"06325e71b1dbd98b\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"ca0e6f387e11a836\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"bb8286db13020139\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"1f4d47f25b74f83b\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"c8e396d691bcd281\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"87609eadc7d8a483\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"64d8791f6fcda0bd\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"19a2e1c1ba0eba8c\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"859040e34d4174ed\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"50c16d1f4c15c730\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"2c85fb2ed8bf84c9\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"5bcbddd147b19877\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"312089430046ac79\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"ad40849832dc86b0\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"5978c348d88665cf\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"3ee42b156c565e4d\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"b218392b55645e7f\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"253fa7f89f6341aa\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"e4db2733c569f5cb\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"f46579df3325eb14\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"f2b1073920055da3\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"ecbbca600d1de2e2\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"6138ca5b6fd92195\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"fef4e83a9cabacc0\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"c79955ac00f24c88\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"9921e0be1961ba5e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"71dcdbcfea471ab6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"2f4317bc2c8e0d39\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"9e40e3b6bd60a739\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"a9d526ee23fb69f3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"d7c15100bc995ba0\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"6d510b59199e53f8\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"5042236317620464\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"d8023ff7bb8c0d1b\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"e5daab3522e4eade\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"16dc6e1b35eae526\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"1b0eaa4900e3d3cb\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"fa2a6bdc703d7978\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"73368f7bcac9568b\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"cd20ca12a8fe193c\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"fe52e61ef6a4fda0\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"d7adb8a5cd30f626\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"6998ce33f9698a66\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"f333f2fb9dc374bb\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"a262b069a480bc46\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"ca29c0f287115e6b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"ddc54c16e2ebb4a7\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"7cfffc2ea1d57132\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"3238fa7b28e11d1b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"770c71f88fa90f5b\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"1c4795fedf17e058\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"ee7a3029483b21e8\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"47608e665f0d94b0\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"74c7692333fc6102\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"a21b6596483cc148\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"273a27a13e116d16\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"68f3a693f1212e22\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"486fe7324bb98721\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"90db820601db38be\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"a652ff3bc6c64840\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"0474fe6762ca8200\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"e368f47286265c60\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"355d7221b9c9492e\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"15c48f53d85434ef\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"91a465d98ed6f376\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"a66fe00cf7ff4874\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"e466ebe7a00323ae\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"bd05ba4bf148b669\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"848ca9f4d76181a5\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"82bd593eddca3970\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"f61d990f46fa9520\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"c15659085c269451\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"31d3bc8e62fc6223\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"a176461697eed9f2\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e685b9680fe52c21\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"e4491a2923ecf137\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"546001a12da88e25\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"9c7fb201f550afab\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"68e3d56f0ff8a333\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"c68aeb228b10743a\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"0b28e3d8455a9705\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"04fba870a4214fcc\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"2dd1522091ec0d57\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"3565578715ef8635\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"3beb99778e7baa8d\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"e71d57d4408dc95d\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"7fa5a9c9c88de6fb\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"811a0d500275726a\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"d548fafcee7c9ca0\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"6c70266af33f2655\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"8fc8c91ee0cdd91d\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"c11698b93374bed6\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"fc16d015f39a25ce\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"6504e36bb83fe6d6\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f6ad47d04be221df\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"327069b8f8028275\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"dcb54dc5b80b4bb4\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"d23610d84fd58d38\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"587c8d19d22c1af5\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"7e31c2f473ba3801\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"631e073728df9eff\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"118de30e6eb04823\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"424bebe0ceea7cac\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"979a3a8143a04979\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"7850d3211dd8b536\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"324db97b0c6e5844\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"f2ef219b590877cc\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"ad5b5be37ed806fe\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"04a1dced66894266\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"2084cf67b9d531ea\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"b75c0fba6b6d6a63\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"1cbde8d3c8bb8c7a\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7e4591b9f4468207\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"6472120f9ef48b66\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"900bcece192add27\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"e8f57d462a88c365\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"e794e8822eb0fd6a\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"bffec9230587b712\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"5e923e180a104d68\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"8a21056a93637aa9\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"6e39815e40c655a6\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"6c374415931c0f03\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"9a3e989742a3e454\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"bca1b596288f142c\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"7797171fe5235b56\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"58d31a5cf0cb878d\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"b95ca7ec56a48530\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"b6dab2b4996a0964\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"e61bff64780ec697\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"0f7d4d77b6f655f1\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"a81829cd451a8fa1\",\"/knowledge-medium/src/plugins/geo/index.js\":\"2d31415425fb5119\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"373fd19c71111665\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"b7add3b3e9ba1843\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"f6a574c787720bff\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"e1621b4965ae9620\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"cf8e24b849be93ab\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"597e7016e1350524\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"b16f56fc804d55a1\",\"/knowledge-medium/src/plugins/geo/query.js\":\"a4951a551011f511\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"a4a15f5c2cd8255f\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"9fdcd8c62f417585\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"edfac968541fcfdd\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"64dd7f95ee0561cc\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"38c609be1b4a635a\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"e68bf96c5c9386ba\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"c78439af9d5d1c5c\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"1b934d8175780a6f\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"6881990c61f76f33\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"9835bd06a1c7989b\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"e8845a3902ed40e4\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e143629221fb61e1\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"4d44244781c8c068\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"faf8e9c2dfddc3cd\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"6d24b2be1056c0b1\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"99832d51c2036f12\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"7e848e562b89e9d9\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"49c7f7967b0e57f4\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"43d7d3bb3f291c89\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"6f145f5b0475e254\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"5a1b07ffa84d8a6c\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"9b6d67a4a3e1458d\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"692a1f84d3a32578\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"54a97edc300be5de\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"1bb67a1a1a8066a8\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"ccb0710fb2964741\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"8fe35b693ac17e76\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"19f2f74283163857\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"3ac8af3f6ad18a60\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"cad5fc5df283485a\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"39781d3f5eec9614\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"374ea5a4bd55757c\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"b6cecc0acae92b34\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"198c6188227227fc\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"5bc5678e66b5e2d2\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"e6addfef8fcddd01\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"dfed5b54c8971156\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"d2eb46e436b1444b\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"2f8ae7fa8284e6ce\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"e97221f52eaedefa\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"14d9048c919a5b15\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"1ffd5c42cdeab002\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"b19933eefbb58af5\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"4d836a8d4b970ca5\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"069785c03ad92447\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"c51a764880d74227\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"13c218c2cf0c2742\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"673d2ecad28ec460\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"33d5ef6694144daa\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"7ccb68a4b23afc66\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"745e26eab809dcfb\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"221391d4d66cfd4a\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"108296fe0cb1d2a4\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"594e9d9d38270c58\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"c332dbeb8cba3624\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"c96a81b35267c255\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"b43a919b96e55697\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"b898e8fc6bace9ac\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"7ca577f17ee8d3cd\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"086bff3e7b693ddb\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"79bb179430d72a08\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"817fa71e93e8e6a8\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"fd18e0c3b85b619c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"cf488682624502ec\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"32149fd346ef65b0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"5434bd054bcef2bd\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"1e62147dca18520a\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"f38cdac945f4656d\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"291a880867dd206c\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"7212c8f4a0bec5ca\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"c8ea890031d1cfe2\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"28ea3c8226fb7850\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"1f95f2d2430a2e34\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"8375441396f0f43a\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"b9d75a7010c13a5c\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"1db499bcf8ffce8c\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"b20f51d7f893e620\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"b149ef2c4e1f9e97\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"db7cd3d8f2b7f8e3\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"e638a1e0ecfe1c39\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"6cd8b41048e4473e\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"7b6fc40f5bbea701\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"df94002732d072f6\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"65ede9bf999068a4\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"d7fab17676f27287\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"a453a684ff13f0fc\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"b9bee480c5d3d963\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"d5c7add4928a2219\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"de4738ac0f637ba2\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"6be37a71723fb806\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"47d15b7177fd20e6\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"cebff74ba71abd16\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"4480d06b8d8b587b\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"b55e1a66f113d763\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"4df27ce9b7131d49\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"82b6f7c4d4a27789\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"379b12ba6f3ab564\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"3a3b97867da3d982\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"ef9aad5ec6c9a2ba\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"d8f1e0e591b90e02\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"623463d7e20f73a8\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"c7d98f73386a4107\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"fc4d5a17ffdf8bb9\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"a8978f1668402aa5\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"618282ef43f9655f\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"56d5c9ca50b254bc\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"c328e83e70033ea5\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"ecd97e7f498f8783\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"4227066aa60506b2\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"2b2774fd6fa158ba\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"27803986083ebd2d\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"849e37c84af89e26\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"1f4d05e4d76ef054\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"5aed8717fbe13330\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"2eb9ad9be90d9111\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"22786c58847fa4e2\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"d684d8b4ff065004\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"9c0d7d3f59aec310\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"2ab580615cecf6bf\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"abd99eb0d107849a\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"6f0531d7b754ac4b\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"fab4ffada8bc0f19\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"cd06cdc13f3310bc\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"3cb115af5e0aceb6\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"bfdb08818d34fba1\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"25f4363d9b23438b\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"d016e49f956c7a4a\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"5e7c0414fe095e30\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"c981d21a9f9242ae\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"7717be67dffe761a\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"b035f00ab61d90e4\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"572833dd1e8cb388\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"5ba901c855308da8\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"e85934bce18e2d87\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"c68a580f7dd1cf23\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"d149971ea2fcdadf\",\"/knowledge-medium/src/plugins/recents/index.js\":\"0cd6c1f7a6fcde81\",\"/knowledge-medium/src/plugins/recents/target.js\":\"4939609020ac156f\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"04407f460e50b0cc\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"4a5371ae696eadcc\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"21683b3d02d1d2c9\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"7e4e753248e997c1\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"ebd3323c5da4527f\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"567f19e7dd66d089\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"e201efbe9e8d3ac6\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"71cff683bf63cab1\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"bd2d0360722916cc\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"dd87ce7669b286c6\",\"/knowledge-medium/src/plugins/references/index.js\":\"3fda4b1e9a8bf57c\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"54b418fd2bf4061d\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"9a5a82d3a39e3174\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"00838754ec9500c8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"5b6b58d59da1d4c9\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c2f549eaf99e6313\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"8e2894c86290cb60\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"9a1ead4615b4ef21\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"ad6be5de9613611e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"f9824bb3894d1b3b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"7fe49eab063f6066\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e9fbcff4e2bb59a1\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"f70404dd9184612f\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"89aea7508681c472\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"8b334dfc7c50ed02\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"340760f5990ed919\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"9e029dbe4c47487f\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"53c48b01b2937fc2\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"e1eda936cfec5c94\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"8881113dd27903c2\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"cf0c3ed1803b85bd\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"5f92ee3583c7f37a\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"9a72b52f6254f8a4\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"0fd5fff0e31fa3d7\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"97d524afdf5b39f7\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"dcb2fbd3a98e7afe\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"d3771fa0fc8049ec\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"d0d1b03805621fa3\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"c73270aac264f355\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"0effc779b85518dc\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"99455a03db378254\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"f0a889553b12ae20\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"118975295ffb78e2\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"085e0279209c93d0\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"cd87bbfe4ee13163\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"8a2bf97d1b91e073\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"3ecfcdc5ba9d4f33\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"957c50d8e069e067\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"b48faf05ffd0cdc9\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"8cc4a740e3e01ef7\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"f3ae4b9e9f5775d5\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"c4069a9a2b1e0806\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"09b2e9df1b5adce8\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"2df74ee4c76c0619\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"0a2c5783bb638a93\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"7c31bc0e27540fc1\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"6243146b3a55eae7\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"f438c1f1c903e779\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"14e3a181ceba1df6\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"42d7b2eabf4b4fe1\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"b33d2d6e463121c4\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"df08ca4d868b2eb7\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"6fecbc429c95a3f5\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"362fd227bc90dd99\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"5fa5ca7b4fde6b03\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"1539890fdc07c152\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"d0c26bb6d8303d68\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"8d22f3a3a941bcfb\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"35f15a22e78161f9\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"6b98aa0cb8e6044a\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f6a1a81ed0fe9bdb\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"63725dadd99e20ce\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"f735cd4d0752636e\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"6d17e4c1e16a590b\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"6090e2a6974c0735\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"db41024845511a4b\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"d2fdb80e6cff3c3c\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"79a24255d184808c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"7b87ae4bb4cedcaf\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"8628cd433e931509\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"3f0160de2b0c4d12\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"5153e778af03bc91\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"8e28df48fdb72b42\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"62300aa02bbae5c9\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"003124e80dc710f8\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"1a11206c8aa741f4\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"faceb05bd5088544\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"2518fc7e38bd8269\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"b374e725c87a9867\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"6cd6e405a51aef71\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"67c785e5a7e7819b\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"b29fd615238306a9\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"22e4ccc248f61df7\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"2277cd52a5971986\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"0e4482b929791f89\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"d6804935d9c5fb36\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"2d978372d7eef4bb\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"431f82ef5350ae65\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"a937d5ee4c32059b\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"7ac787230be2f8a6\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"9438345202e55cba\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"6c2e299bbf4f6ca0\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"cf014782bee06ce9\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"642aa732101aa3c8\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"f86c408f8c40c9cb\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"9ea921bc1fd5c4ee\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"64ac718b7ad51277\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"833ae1fdbf350d6a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"8b978d772810bb26\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"00ad2d38e8ac51ea\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"52e5f1a8dba546f9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"df673b2d60f56926\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"2ffc3124220fdaf8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"4ea652bdca9fba2a\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"d2e23d855180f1a4\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"6c98da9ab4f9bdf4\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"56be31b9ea175f70\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"00a0e235adcbd9c8\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"2744775b40236730\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"6f82e2542f456de1\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"1c7c6f9b1c9753c9\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"663a328704bf94db\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"f11dabb531acbfb6\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"88be2dab4d5977a3\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"a0edc109aa1ad364\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"1f21143ab88ec943\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"67f720da6f793524\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"89eac79997624666\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"c2b14c644fb3424f\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"3b593470b2073826\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"7cf50e475707de09\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"c69adcbcd38559b5\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"48798290e8071821\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"db82def8bffdfcb4\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"074ae6de1b56496c\",\"/knowledge-medium/src/plugins/tables/index.js\":\"e7d5d5f29a03d41e\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"bb3c0ec7fb77e15f\",\"/knowledge-medium/src/plugins/tables/model.js\":\"aec15dd159520917\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"29bbac3a85fa2e4d\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"309d085ac375f02d\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"ceddcab7fe965282\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"2f1754c126829955\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"fa25d4a02e6e03cc\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"dfdde57629e27882\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"f147d1dffde6db2a\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"add46f2a02d689b0\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"990e064ad581612b\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"37f6b6773d89aec8\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"ecdd2f32d028df57\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"ea37db8a80ebc1e8\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"43e419524028dcbc\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"8f26056d9df6e1f7\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"eecb0fb1fe92feed\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"8a90669c197bcc42\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"81c161740bb758b4\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"1b26666d196c0667\",\"/knowledge-medium/src/plugins/todo/index.js\":\"2762d5cb07b68956\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"d72ff96f3cc027a0\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"ba3d33eee9fbee88\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"6d4e8eab3b1a8011\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"5ce6d49e53ef74c8\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"81dd5836508a606a\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"a0cd52cd4d641f79\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"42c432784db652a0\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"f1c0b8da9c9523d0\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"3d9652cf10c61a87\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"28214252c58c6508\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"eed142ef47ba98a8\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"b22eb95e47a7f567\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"f0d3b80654b6bd3b\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"981d8cc197bde6aa\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"d1144ed43ba3f1f8\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"10ab9575acb53ad5\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"e83866d0bc022347\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"7a1df61d017ccf47\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"b06688e4709e0257\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"f628dadadb5d6ff7\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"7efdf80152352845\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"6ad304dd9e2a054f\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"ed9e23df355e3c3d\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"6f941a385292dba4\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"655f4f0f34154bce\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"d851d2bac2ae8701\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"69ff76f147ee10bd\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"90997f30c8c56592\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"5a8d91d4c1cba4a0\",\"/knowledge-medium/src/registerServiceWorker.js\":\"a4ceaadbb9b2d558\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"8e6614afe5c40afb\",\"/knowledge-medium/src/services/accountSession.js\":\"219dbe9be153c16b\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"59151c71297d9058\",\"/knowledge-medium/src/services/authStorage.js\":\"e629abdbf026cbe3\",\"/knowledge-medium/src/services/powersync.js\":\"e77dd0fd0a0d9b20\",\"/knowledge-medium/src/services/supabase.js\":\"8d24782203e60ac2\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"db5b80d4c8a87e65\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"3d0ea51a2ff3ba73\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"db5eefe0d845150c\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"9f80d596722e4aa6\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"872d2275e42e43b8\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"3f9b05122da570a7\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"03cd38d6561a5148\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"2ca2b19578e75552\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"df95937319fee73c\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"7ae48ac21f0c5ba0\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"20fe7a660abf9eb7\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"d368642fc330ef33\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"001cd42076a91086\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"ae39b7a3bd9facc7\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"b28c89d3b81e8d3f\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"015d3d870dbd3e25\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"1b834bdc37d8d0e2\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"1e1720cd188206f2\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"41cb8a1d30ad84b0\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"7369004aaa6acb63\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"0d2170b33e967ee5\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"7396d6fea1f78e6e\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"8ce4c7230fe7eda6\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"26dc868c32e93ccd\",\"/knowledge-medium/src/shortcuts/types.js\":\"4d8492b5b716affe\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"01ee343fd37af79c\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"dd0bf43d6515ad9a\",\"/knowledge-medium/src/shortcuts/utils.js\":\"e9cfe7129cfd03fa\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"1a5f41c4ee7a8cec\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"2340f54e59bc0fa4\",\"/knowledge-medium/src/sync/byteTransform.js\":\"13820afa10a003ee\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"4a9e7e25128659ce\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"4e94e44bdb335d4b\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"6c9acc4cd8af2cb9\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"6cf5e1b2b4635d64\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"1fb32dde260e5340\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"b1cec4102051a296\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"eddf65474c989732\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"2cbe745d98282bdc\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"91382a478864f8ac\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"8da28de763085419\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"eda50fd8b3d1d501\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"bda2980408142b6c\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"581c2f90f94aa45d\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"1d294f1fbee8d0e6\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"9969be5699dd7ae9\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"b16f50ab68b03647\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"0dfe371207a175e9\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"8da959bd0a06f595\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"996cce316f5a7633\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"82569cb26b3abcd6\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"1ebc7c0a309d5c7b\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"c66a8ef921cd451d\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"a080634741fc55c4\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"c058bf78f560e19b\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"dac581d857fbce99\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"d22a281ad431644c\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"ad1734528539c340\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"28746518132613e1\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"b926b7a6c5b6879b\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"1aa721c4266804c1\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"02b2367eb63a98dd\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"de6ea92a5f350877\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"ca4c7e20bda9ef17\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"bfa09b6c68348a5b\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"68d948dadd03aefa\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"e838821522533988\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"9a45cabf2dd7653a\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"599ad73df5bca9ab\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"fff743cbdb3cf8b8\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"78bd645bf5353c3b\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"d2722395ffc06427\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"700507c82703397e\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"129e6d96e7a03c1d\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"7c6de9e195f9abd0\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"ad3449bd73a70225\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"8775b4c2b8baf233\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"cc3cd53f28b76a0f\",\"/knowledge-medium/src/sync/transform.js\":\"4cbd5b29f5bac195\",\"/knowledge-medium/src/themeBootDefaults.js\":\"5031fcf8ead9b2b8\",\"/knowledge-medium/src/types.js\":\"ca3387e20ba0df41\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"cc447b9286aab060\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"fce3638d48100126\",\"/knowledge-medium/src/utils/array.js\":\"7ada18fd1463135f\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"7ce2dd6969fef246\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"f89cf3f2cc9ff587\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"b990e41bf25788eb\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"f4269594e3016705\",\"/knowledge-medium/src/utils/callbackSet.js\":\"8d9de867cbc73204\",\"/knowledge-medium/src/utils/clientId.js\":\"e5a2788c52fda7b5\",\"/knowledge-medium/src/utils/codemirror.js\":\"c0f463de07aea188\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"10d20cf97867326b\",\"/knowledge-medium/src/utils/copy.js\":\"0bbb639253d5efe3\",\"/knowledge-medium/src/utils/crc32.js\":\"7b86c1ceace1267d\",\"/knowledge-medium/src/utils/dailyPage.js\":\"d6ffddb552cdc205\",\"/knowledge-medium/src/utils/dbForensics.js\":\"82028047c7fc677f\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"e7bb50fc2175f86e\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"6c24661843767a11\",\"/knowledge-medium/src/utils/dialogs.js\":\"48e973f8fd67eb40\",\"/knowledge-medium/src/utils/dom.js\":\"86523e79751fddbc\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"543ccb3f460fbf5f\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"b9007386f771a4e2\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"36abff2bd04fac63\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"6065190220064967\",\"/knowledge-medium/src/utils/flipSlide.js\":\"215f6f455cd395d5\",\"/knowledge-medium/src/utils/fnv1a.js\":\"0eacd92aa7b4ea80\",\"/knowledge-medium/src/utils/formatBytes.js\":\"883bf35391240a71\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"9c07eadfe3727b4f\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"cceae549675f5dae\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"cff3327675b4c785\",\"/knowledge-medium/src/utils/importFile.js\":\"3a6df8e7300765f1\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"de72fad403e8e51d\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"fb02c3203216e4ce\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"6168f3075a4bbc41\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"b4da00795456a6f4\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"82c19dc6f33d8456\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"137fe9c849a4013a\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"410ba8e38232f65e\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"059117dab22cd023\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"225f942d89c9824f\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"9e972b455e72acf6\",\"/knowledge-medium/src/utils/markdownParser.js\":\"d91bede391d258d6\",\"/knowledge-medium/src/utils/memoize.js\":\"7ff5d83fc52e748a\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"55e75834e0ad4000\",\"/knowledge-medium/src/utils/nameList.js\":\"8ff4fea5ff3fdde4\",\"/knowledge-medium/src/utils/navigation.js\":\"be2f7184f87a073d\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"339136ffc6b3d76a\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"49c21f3afd0b95b1\",\"/knowledge-medium/src/utils/panelClearance.js\":\"aec31c70e6b836ef\",\"/knowledge-medium/src/utils/panelHistory.js\":\"f0e24f1e7eb304e2\",\"/knowledge-medium/src/utils/panelLanes.js\":\"c9d5e237ee38f788\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"43556a5e1aa0e798\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"902129c7bacb7813\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"faf055359eddcb6a\",\"/knowledge-medium/src/utils/platform.js\":\"78076006ca6e1869\",\"/knowledge-medium/src/utils/pluralize.js\":\"bc9018f568e7f864\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"cab75c73f0e0e56b\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"f6b55711c4317347\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"f8c2336383ef1f1d\",\"/knowledge-medium/src/utils/react.js\":\"3239765cfd0cb40b\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"97b46d10270d922e\",\"/knowledge-medium/src/utils/relativeDate.js\":\"e065a38c6d3f9c79\",\"/knowledge-medium/src/utils/relativeTime.js\":\"8482fe1af56a8007\",\"/knowledge-medium/src/utils/renderScope.js\":\"6ecf843aff3f0da4\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"af7f96c387f501db\",\"/knowledge-medium/src/utils/routing.js\":\"36829242b375f04f\",\"/knowledge-medium/src/utils/safeMode.js\":\"d2015ca7315243d9\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"c5578330256e76df\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"8bcb4c668624b43e\",\"/knowledge-medium/src/utils/selection.js\":\"c14140e8ac193e31\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"f3a8006e1bbd1d3d\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"617d8c772fcfeb47\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"7e6037c0e06edbbe\",\"/knowledge-medium/src/utils/state.js\":\"8dc4f005df8896c1\",\"/knowledge-medium/src/utils/string.js\":\"bdffb19706d06667\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"a2d87616812e1e93\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"93fc2036b7410533\",\"/knowledge-medium/src/utils/toast.js\":\"9b1d74fbfb6805d2\",\"/knowledge-medium/src/utils/toggleStore.js\":\"17fa22de8a819fc1\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"b622a4bd63f3214e\",\"/knowledge-medium/src/utils/userActivity.js\":\"d8d50fcbce37d96e\",\"/knowledge-medium/src/utils/viewTransition.js\":\"bc8b2ec787de9a35\",\"/knowledge-medium/src/utils/viewport.js\":\"7586302f1b3281c1\",\"/knowledge-medium/src/utils/webLock.js\":\"484d4280fc587259\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"1230a39c74c1c193\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"18d2d06cad3b791d\",\"/knowledge-medium/src/utils/zipArchive.js\":\"46307e0d9b3b9b74\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"8962202222fa51bc\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"4ec1626ae45465b5\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"78c849c722455460\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"eeca1761ce456289\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"0ba382f27272660d\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"8b4419d476d41476\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"6eee0bfba8f199b4\",\"/knowledge-medium/src/vendor/react-dom.js\":\"02687add683a6de0\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"8e864f8515939877\",\"/knowledge-medium/src/vendor/react.js\":\"a8268bc9132489ce\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

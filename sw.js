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
		buildId: "1a7b3c529921-91189b4c",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"41d6fe157aecc73b\",\"/knowledge-medium/index.html\":\"41d6fe157aecc73b\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-C82fNlJx.js\":\"03c0ee98ad138ce5\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"8ba0ab3da4c834c9\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-boQDXjgi.js\":\"1fac4984d5c14d36\",\"/knowledge-medium/chunks/FacadeVFS-p1_3k1f1.js\":\"602f8a9f0ea54ea4\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DlGPLoLw.js\":\"6a2e2849b7e646fd\",\"/knowledge-medium/chunks/MemoryVFS-D4tAeQEc.js\":\"e898364db069c099\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CB4AfvKY.js\":\"19d1f60959e7bc34\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CBbBRXwX.js\":\"326d9894a276ba08\",\"/knowledge-medium/chunks/Preview-B1Rx52Gj.js\":\"1c4854e3c704bcac\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DhvJuosb.js\":\"7159b280320f6ecc\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-ClK_CyPI.js\":\"be220628451bc98b\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-D_Nklgr2.js\":\"dccd1012e8fa9fc8\",\"/knowledge-medium/chunks/freezeExtensionImports-D5cNie4R.js\":\"f4d79710e34c4376\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BKCiYytm.js\":\"666dbe22a7e2f989\",\"/knowledge-medium/chunks/react-BfczJv8N.js\":\"538cfe3e28e8d4ef\",\"/knowledge-medium/chunks/react-CMRpnIL-.js\":\"af05a4d12a907f5b\",\"/knowledge-medium/chunks/react-C_Ia17xv.js\":\"6e87d5297274b767\",\"/knowledge-medium/chunks/react-CgZphPtd.js\":\"21fda7507724a070\",\"/knowledge-medium/chunks/react-CqMgMVku.js\":\"2f5185ccada16086\",\"/knowledge-medium/chunks/react-DXsXTQl-.js\":\"8ce82b3d5e43d155\",\"/knowledge-medium/chunks/react-DgahkunY.js\":\"33e3e24fe0ce8015\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-ZBc-O0_x.js\":\"2fb7bdefca138e7b\",\"/knowledge-medium/chunks/react-dom-server.browser.production-6LySmuZP.js\":\"85022c1d532b4216\",\"/knowledge-medium/chunks/react-dom-server.edge.production-j5sNItTL.js\":\"fc1a48f0c4f3e516\",\"/knowledge-medium/chunks/server.browser-MrjKUdTg.js\":\"f9b4a2dc711e2734\",\"/knowledge-medium/chunks/textarea-CgivE-Cs.js\":\"ab39d774ec737bbb\",\"/knowledge-medium/chunks/ui-D_ZxcThW.js\":\"3cbed707631dc56c\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"6bc4ae3d93c1f2df\",\"/knowledge-medium/src/appUpdate.js\":\"305ea9965bceac35\",\"/knowledge-medium/src/appVersion.js\":\"bc61f14f0451ec6a\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"af8b18c9e2e5540e\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"36d74f2a5e216d87\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"e04e7812a4a3319c\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"c8f5d47880922739\",\"/knowledge-medium/src/components/BlockComponent.js\":\"4cd38d9ce6a1abff\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"2e28df5e10e01471\",\"/knowledge-medium/src/components/BlockEditor.js\":\"742aee2bf4b5c1bd\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"6b0e23aec6766a56\",\"/knowledge-medium/src/components/BlockProperties.js\":\"f2fb56787713b46b\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"b40927e05a10dd24\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"bdb1d6884ae484d4\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"d43f084c691a72e6\",\"/knowledge-medium/src/components/DividerHandle.js\":\"e5dfe616d28160c2\",\"/knowledge-medium/src/components/DraftEditor.js\":\"28780ef4f54f65eb\",\"/knowledge-medium/src/components/GutterPill.js\":\"35092c033ca1fb14\",\"/knowledge-medium/src/components/Header.js\":\"4a510b5105884790\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"093d3ee637ebf69d\",\"/knowledge-medium/src/components/Login.js\":\"62a72e009e8cca0a\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"6d5c1d4dc9c9ee21\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"0d66c463ce4eb404\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"bc0c97e9e4cff415\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"430aac1fa380a3a0\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"640354a96c37cb2a\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"aa6b425ffa56b216\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"85d2d0bc7270edfa\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"1af83763a17d5b36\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"413ef994fcc93ccd\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"9618e5caba5dca69\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"11bcf8a7a03d974e\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"ce4f087d5f0b4e70\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"af7639a4813c9b0b\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"9994fe4ee6edb963\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"d9f05405f307fea3\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"9770d40fca2af589\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"aaeeaba15516a5ac\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"8027422a42e70dc7\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"4f9f0d7df1934e58\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"af44ddf0c380c748\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"360a94b707252d1e\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"d3609b328ea53c4c\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"071788f275763006\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"a24412af93662933\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"1562a18675cff9b0\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"543c93a642d9ebf2\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"96606942928f8fa7\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"916f6b8382a372bb\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"6d0ade53a8cdcca5\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"b2b2a87cac6d6f90\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"9cb4e63ea19cd201\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"45f9c8b404d24624\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"e7de85f99551da3c\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"1a6e589d2cb09c24\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"fc58d472a263fffc\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"85ca7bd5f61b833b\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"30ecb9626f8d52ea\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"2597346a7eee6625\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"8aa97c9b36af4932\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"32069c51f9b5d231\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"9304625694a5dbfb\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"a5779f87b6a7d597\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"70a7cc8f95ff2002\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"e6ba731c210a3501\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"029c2fac3e60b730\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"e3543f7d28a631a6\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"bfab23cb73739988\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"0bc31a5dfb64a612\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"bce0b41a902aa96c\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4755e1039af4b8fd\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"5984e30e85e2276b\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"be0860c1a21c6cc9\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"1f0840959a900e6c\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"5d8c5e08a81bcacb\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"cf6b186cf1f79e80\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"b74f16b6bae757d5\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"ac3c43cb81c3f7e1\",\"/knowledge-medium/src/components/ui/button.js\":\"909e12b8c3726135\",\"/knowledge-medium/src/components/ui/card.js\":\"e30afc1af87b3998\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"4d37ad7479177b58\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"444779e1fa4d9a52\",\"/knowledge-medium/src/components/ui/command.js\":\"104fd23574fa4e10\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"bf17ac298686a22c\",\"/knowledge-medium/src/components/ui/dialog.js\":\"775f72e1ff9dff13\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"e632d2476567df4f\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"a6298c7e9015113d\",\"/knowledge-medium/src/components/ui/index.js\":\"e0a778a5ae623823\",\"/knowledge-medium/src/components/ui/input.js\":\"68bf907d46c1f1c7\",\"/knowledge-medium/src/components/ui/kbd.js\":\"cc6936072791f0cb\",\"/knowledge-medium/src/components/ui/label.js\":\"8d1b5572ec1be735\",\"/knowledge-medium/src/components/ui/textarea.js\":\"3da7d6247ce3ebb8\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"66da8e6a2956995f\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"ede689b699b22eb0\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"7bf629b406bc857f\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"0bcbce36c171ee20\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"5348ec2e581f2dd1\",\"/knowledge-medium/src/components/util/error.js\":\"ab6c578bc1c79261\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"20db6a9b2cdd9b43\",\"/knowledge-medium/src/components/util/suspense.js\":\"b188caf7f9c831f6\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"e5f98c159abe6a9c\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"7225af47fc977b76\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"ea87a9e8d905192f\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"e0d0ab141a66d894\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"647c20e492b75cbb\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"768200d73a5dc3b9\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"5f935a30580affdd\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"00ca9c4625d40358\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"0e7e4b391ebdf4b6\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"4e5c6159fc560b16\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"4eb0724673b39b1e\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"c6f5cad99a59936d\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"2224bbdcbc0ef891\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"0addbc1c68744d42\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"1f7012815d0dcb65\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"a2fea364dc8b1599\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"3fa9df599f97770c\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"94ff5c8cef7696a4\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"b9fef8d6e65fcba5\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"dbb86ba86e4ba26d\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"4593143728060411\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"b3deb0a9324ad5c9\",\"/knowledge-medium/src/context/block.js\":\"3b4c38231133c9ab\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"68bb1b56dc993cdc\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"b19a564fb33d2f80\",\"/knowledge-medium/src/context/repo.js\":\"3b16a0758f0e5c55\",\"/knowledge-medium/src/data/aliasClaim.js\":\"8949cffa016df7f8\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"675dc09a6b7837e9\",\"/knowledge-medium/src/data/api/blockData.js\":\"c6fcc13e84947737\",\"/knowledge-medium/src/data/api/blockType.js\":\"cbf588a361d6505c\",\"/knowledge-medium/src/data/api/changeScope.js\":\"590f0963162df7bd\",\"/knowledge-medium/src/data/api/codecs.js\":\"0d44aea8e3404334\",\"/knowledge-medium/src/data/api/derivedData.js\":\"183609a2787c86d7\",\"/knowledge-medium/src/data/api/errors.js\":\"8fcf48d79ca11913\",\"/knowledge-medium/src/data/api/events.js\":\"b2423d9a7ddeaef2\",\"/knowledge-medium/src/data/api/handle.js\":\"4912f76656988d77\",\"/knowledge-medium/src/data/api/index.js\":\"64d86d433c971272\",\"/knowledge-medium/src/data/api/mutator.js\":\"d411a7e588069441\",\"/knowledge-medium/src/data/api/processor.js\":\"25dc277f9b8f1408\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"7833c1390c3449de\",\"/knowledge-medium/src/data/api/query.js\":\"6cffcb812ce083d6\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"cb7f0e2635feb68b\",\"/knowledge-medium/src/data/api/schema.js\":\"4912f76656988d77\",\"/knowledge-medium/src/data/api/tx.js\":\"4912f76656988d77\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"f53acc751f05deb2\",\"/knowledge-medium/src/data/api/user.js\":\"545cdb56d29b4a20\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"85a0bb302a0fed1c\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"eace7f52294419b4\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"0b8d2f805eec5a80\",\"/knowledge-medium/src/data/block.js\":\"a705546a1061c7ec\",\"/knowledge-medium/src/data/blockCache.js\":\"423ae2a66dd1b610\",\"/knowledge-medium/src/data/blockId.js\":\"b5d5f68ab5bd62a8\",\"/knowledge-medium/src/data/blockLiveness.js\":\"02e16c8d3b0a2219\",\"/knowledge-medium/src/data/blockMerge.js\":\"e1bf13e31fa1cbcd\",\"/knowledge-medium/src/data/blockSchema.js\":\"0cabf135e2c3fc15\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"861a4e3b29eecfdf\",\"/knowledge-medium/src/data/blockTypes.js\":\"aea235e25a367c45\",\"/knowledge-medium/src/data/childrenView.js\":\"d56afddcbe89fdc1\",\"/knowledge-medium/src/data/clientContext.js\":\"399ca235a12ce034\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"bac48ba8529e6ed6\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"6121a21b58bcf87d\",\"/knowledge-medium/src/data/derivedIds.js\":\"b1308c3437d48ffe\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"ad2a253bbeee677a\",\"/knowledge-medium/src/data/facetBridge.js\":\"064516d8301d5b17\",\"/knowledge-medium/src/data/facets.js\":\"be15eb5804aba537\",\"/knowledge-medium/src/data/globalState.js\":\"434814bf4b42c3a4\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"9240094db8522623\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"badf493e7fbab8ed\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"82e7d29ff9701c4a\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"ac4119c88c11b7de\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"c9ea9d41aaecfec6\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"6d152df6e7c69ec0\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"418c108dcec2f97c\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"c779e58e032b9d78\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"1ecf5d96e075b3a2\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"09f05dbd28cd3ba2\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"538cc73a60c8625b\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"db1eb674fab5e4f0\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"68fc646a3ea29f1d\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"ec1161605b61ae37\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"08e39c5697cd2dfb\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"3fc85591e0c40928\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"5be481bd6cff5989\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"e71a8b3e6afba357\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"7dc53fa64a65ec73\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"9fdca30fd1ce990b\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"23ae8f7e3862f095\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"c76521573d347d57\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"7511d0b0d43792f4\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"1b76847a722651f9\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"5486aa56b1739bbb\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"8e9b59dad068bcc7\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"b7638c173fd3e557\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"377a6dad55c31678\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"a1cbcfd858f0d36b\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"744d00131644d870\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"ae6829d86a11f230\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"62bf9ca07055da11\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"1f796fc6c21dd14f\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"e5fe4de0610fa727\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"cc983e96d3843f60\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"f4dec219865cdda7\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"b2ef53426c44bcf3\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"2eaf1066ae91b6ba\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"ad72a3bf7fe5b2f6\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"690bb12733ab212a\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"1e465f8e81b91b93\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"c951987b51218d90\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"0b32040958b93fc3\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"396520a73a28cabd\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"4f95ad901b2d2a39\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"155f308b89a069ef\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"5e8a094c1962a946\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"d8aa6184227bbd9f\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"d4a5a98e44eb2e4d\",\"/knowledge-medium/src/data/invalidation.js\":\"be27be3d7558a8e9\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"ea8880aeebba838c\",\"/knowledge-medium/src/data/kernelPage.js\":\"c0541d8ef6cd18ed\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"07fa0d1eaeb0c8c1\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"3968fe8ae64cbd6b\",\"/knowledge-medium/src/data/localDbStorage.js\":\"e7e1341ee4f56eb9\",\"/knowledge-medium/src/data/localDbVfs.js\":\"c1169441ed545bd7\",\"/knowledge-medium/src/data/localSchema.js\":\"746f74ef45ee67e1\",\"/knowledge-medium/src/data/maintenance.js\":\"789945e060b83f28\",\"/knowledge-medium/src/data/mergeProperties.js\":\"a35e3858e0d73a99\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"a95215ad31a99d27\",\"/knowledge-medium/src/data/migrationsPage.js\":\"83540ec3d5e34dff\",\"/knowledge-medium/src/data/mutators.js\":\"99c5dae481b6d27a\",\"/knowledge-medium/src/data/orderKey.js\":\"5b6aa069d165fab8\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"00b1db560b34b529\",\"/knowledge-medium/src/data/outlineSurface.js\":\"087a94cc0380454e\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"f20dab48a2a0d605\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"7dba63a7c22addc7\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"0aee2157e5369373\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"3028f1022b44125b\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"8086db15801aff4a\",\"/knowledge-medium/src/data/properties.js\":\"4d34ec0e80243828\",\"/knowledge-medium/src/data/propertiesPage.js\":\"2e57e972787ebf79\",\"/knowledge-medium/src/data/propertyChildren.js\":\"183f1acfbd63923f\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"abc2c6016b9846af\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"35c37e0db0bcef24\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"ea162e943903c7eb\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"3f9738695983d93c\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"ed46c6f4759be0f8\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"87470e422e948f49\",\"/knowledge-medium/src/data/propertySeeds.js\":\"8b26930091356d8a\",\"/knowledge-medium/src/data/recentsPage.js\":\"0fdba9637fb8c02c\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"b96666a1ca64c4dd\",\"/knowledge-medium/src/data/referenceBlock.js\":\"0b06e3b225fcafd9\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"215b1454824062c8\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"7504c41cede467ff\",\"/knowledge-medium/src/data/repo.js\":\"c8a2329a6025bf7a\",\"/knowledge-medium/src/data/repoProvider.js\":\"5f8df3706dfab866\",\"/knowledge-medium/src/data/rowProperty.js\":\"be815154d4c12995\",\"/knowledge-medium/src/data/searchFilter.js\":\"247c5b82c8c6f800\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"cd57f7ab3550a189\",\"/knowledge-medium/src/data/stateBlocks.js\":\"1c483287c26b4874\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"edc302ca22ed0172\",\"/knowledge-medium/src/data/structuralInsert.js\":\"d1017f544d52bd49\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"43582ba0b81d4ba7\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"ac572251e7647cfb\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"57850550649d6c1e\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"c9569629468cd589\",\"/knowledge-medium/src/data/targets.js\":\"a727f677e1f60600\",\"/knowledge-medium/src/data/typeColors.js\":\"fa6e0018a0a968a7\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"1ccfc7a4a0e838dc\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"a2ad10c2fcd6f47a\",\"/knowledge-medium/src/data/typeExtraction.js\":\"725cf5ef41c64787\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"efd02ea07a4791a8\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"9c463e8f9033ab4d\",\"/knowledge-medium/src/data/typeSeeds.js\":\"4e9731216ad9766a\",\"/knowledge-medium/src/data/typeTagger.js\":\"6aeaae466d2614a3\",\"/knowledge-medium/src/data/typedRecords.js\":\"1a6d805745f5038d\",\"/knowledge-medium/src/data/typesPage.js\":\"9665049ef3811bb2\",\"/knowledge-medium/src/data/userPrefs.js\":\"1ad41b01727b1023\",\"/knowledge-medium/src/data/userSchemasService.js\":\"1a813b8dc1b996b4\",\"/knowledge-medium/src/data/userTypesService.js\":\"517edd81448a09ff\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"c14729e1242b4900\",\"/knowledge-medium/src/data/visibleChildren.js\":\"394cebfc43756819\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"f1b4d44cd5d37d12\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"bc5031baa012bd74\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"825a86e81897c981\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"e6ad3a335dfc7c65\",\"/knowledge-medium/src/data/workspaces.js\":\"cdbc8473ddb4933d\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"9f1139c7052dfadd\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"ebfd0fe722fae3e4\",\"/knowledge-medium/src/editor/atTrigger.js\":\"a980a815ed691d9a\",\"/knowledge-medium/src/editor/autocomplete.js\":\"fe72950b647d266b\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"4f79d93fa8edd5aa\",\"/knowledge-medium/src/editor/contentFlush.js\":\"90175f1fad0443af\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"81bd65360a2e2669\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"2472b723225258f3\",\"/knowledge-medium/src/editor/insertImage.js\":\"30eb96e01abf2ab8\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"c81efeb691e554a1\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"fcabe211ae67b9ed\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"976cd53a8cd79cb3\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"651a6c41ea9ef529\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"43a4ce0657688b70\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"508b7c7ee51f3011\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"71966b8a02c85cf1\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"a666601ae1ba962c\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"110842d7de1ef1f7\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"c5634899aab03f58\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"cba820d305eaa737\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"be69ab1c25207f34\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"9952d49ad86719d0\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"89c69bd2a1ff1cb7\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"ad41b337fb2e10e4\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"61ac41a9a31e18bb\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"daf912af1359894e\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"4ac3a91785448399\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"3a3114c66b0c322c\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"5e6011455b27b900\",\"/knowledge-medium/src/extensions/core.js\":\"8a119b35d335d042\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"83a0cb2bbbba0679\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"e7f1d64aa7a42521\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"b5efda399404f377\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"7cad92b36ccd0d61\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"04150123d2d7e94e\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"fcf1a90decf53cf0\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"55115167be3075ec\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"1fa932657037b965\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"5e1f3b4b119d57e9\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"add4e8fd8c192fb4\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"4d0c82abca228268\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"23f3368cf612d2b6\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"40674ada95e98083\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"779c4261deff8173\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"558d13ee9b908332\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"945fcf322ee42774\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"70795d47249d5519\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"8f52db5c60029633\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"e3a396767742bebe\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"e7cff3e74883404c\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"dfe4371e94ae106e\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"4300ecfa5d146a5f\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"e182cfd863eac6a1\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"84019e6ee31a4faf\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"a03b8deae07e1dbe\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"b1c07ea64c9d539d\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"a7cb82409287dc28\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"1281e8019db8a1c5\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"205dcfcde6edcb32\",\"/knowledge-medium/src/facets/facet.js\":\"b2af4d5ca6437759\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"f6a7e4fdf842bcb3\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"8fdfc3b21ff9120c\",\"/knowledge-medium/src/facets/togglable.js\":\"9d355de44d95069f\",\"/knowledge-medium/src/facets/variantFacet.js\":\"28425d40b15d2ae6\",\"/knowledge-medium/src/facets/verbFacet.js\":\"31247a0af05d13c4\",\"/knowledge-medium/src/hooks/block.js\":\"4cb903b94630dcbf\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"4c9cba2f30903e37\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"20220ca2a406a12a\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"4984eaff8b2be5a4\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"e7125835016d717d\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"cf87d46624545002\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"eb3480925dc3252d\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"23d676696ffda214\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"cc1c15a524ee43a9\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"277de80b7cfdf8fb\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"3762e2bb031697e0\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"f84becea56c022ad\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"257e1af149d0c320\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"24f7c5fdfbc264b1\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"16a9682d7037f177\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"1233f9d91fb1ca17\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"73bc7e1616936a3c\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"2d637666f94019b2\",\"/knowledge-medium/src/lib/utils.js\":\"9ee92dd1efae904e\",\"/knowledge-medium/src/main.js\":\"07d791dc5feecb88\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"7234f8e649cb3187\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"53c16038e1bf962e\",\"/knowledge-medium/src/markdown/context.js\":\"2e04ea8ec6fa3308\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"b392e1acb6f347c8\",\"/knowledge-medium/src/markdown/extensions.js\":\"229af4e11151a4ee\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"ad6dd329a7f24ed7\",\"/knowledge-medium/src/minimal-editor.js\":\"f08857e59cd278ac\",\"/knowledge-medium/src/paste/armedCut.js\":\"3aa8f7a115a37b71\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"8238d7147a2cc80d\",\"/knowledge-medium/src/paste/clipboard.js\":\"0e2340b4a1f20f72\",\"/knowledge-medium/src/paste/decision.js\":\"9cbf133dd33a7264\",\"/knowledge-medium/src/paste/operations.js\":\"217551dbc2e8ca17\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"79564cc949db3b31\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"8fe416ffdb2904ac\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"174e4c6aef315dac\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"f09cc8e70f54df12\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"65d2cfaf3a7c2105\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"88cd25f4a6efaf28\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"4e074ffd52a419b2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"5c01e45daf6626a4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"c025e73fcc3afbcf\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"fad36b31599311d8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"74655ba25f8b1330\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"f865347c4e593e54\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"dff278c2ea8a424c\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"d4cb232e747d9bc0\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"666de171fc1b6924\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"5263fd7601f4e256\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"2e3acec62b394265\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"3c63b4da2f9178e2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"d6a2cffb4619aaab\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"a792680ac81c6fa9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"ad2a67470b2bb3e3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"48cf7761e587334c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"73b99a5b564b7eb5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"49f171757e97cda5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"4655bcf73dde36d3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"63ba461d425abcee\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d07ffdb7ae6b522f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"b49b1034507073fb\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"b4b02c6bc03ee025\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"da2beb6e6b4ed1a0\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"dcbfec59d1f3527a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"dcaf876122bf54b2\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"e456ba4fd4e1580a\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"e7e095c670b7cb69\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"6be10e4658cb92de\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"5c33b7f18091eb36\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"8cb170fd64e4f07c\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"90745cd0c10bd778\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"0b351bc3832290af\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"cbad4185d37cc684\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"f54f8198741c38a2\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"23d7df4a6f5e816c\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"b35df63f09eb84ca\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"8f7fe32c6ec6b111\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"4838ec5c604d95d0\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"4df3630f49f5002c\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"4b686ac4b5883092\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"f7b22fe9b00e3868\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"ee01d3e2ef064197\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"3100bc59746aa441\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"473e251a29eb7202\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"006270a31bbaf5b5\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"d5bb02d57ccc5848\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"5d7a8b088f3e32f5\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"3a2769a181c218ad\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"4657b0018174f6ed\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"931a60cb8b09d964\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"843a14b3cffbcf5a\",\"/knowledge-medium/src/plugins/alias/index.js\":\"0c500e1c2101eb2a\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"a8b9da9d8f3a8335\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"395cfc0a5054e047\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"a50cf06ab4803be8\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"9eff847be405087a\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"507667edca56718e\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"e565eaa877497d30\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"80b06fc54eb04389\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"10525d53bdb6bb5a\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"1d4d9ccf883946fb\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"5523bda4305a065b\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"f156cd40d1dda1f9\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"37d32dbeda7d4a0a\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"cbfc737bcf98bf35\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"3073155fd25b9ad7\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"80e97a5a50f0b6a8\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"87cb1ad0d8e29753\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"6830e7c2047e0f4a\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"160fc42363a14e26\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"7176807c95280e47\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"fec7f7ba3cca64a3\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"d5b552c543ce3840\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"48343f37cbe031b2\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"fece1bf35c3dc249\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"0beb95cf93a0b96f\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"c5a6f9ab68ae8f44\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"d4a0673814bf01ce\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"20e7925bf39cd350\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"216fa62419964e82\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"71260fa0049c4a42\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"67d23dbbe7283ed9\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"7f294ec0aed44d55\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"3a422932d3955d0f\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"a9ac01d2ef178b21\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"e6c0205adbb0c8c0\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"a14a44ccd8d66c35\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"5dcaa641b71df768\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"12460d19a8900896\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"30e86f08b9170874\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"df88dfce5357c4d9\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"876e3c8764e67c5d\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"700591bfbfddffd5\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"3e9f389b26404614\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"f91dda458061bbda\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"97d6264e113165cc\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"800929a8ffb076a5\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"7cdebffe84803141\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"389ac25eaa171f40\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"413b573dc4450fa4\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"8a600c1aa70fafd6\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"f3ff4611c20b949d\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"051cc72fd1afb7ab\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"9d878f5d1050c69a\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"b392c64a274ced17\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"b2a8a3baf33b3791\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"1a0852f6caf81224\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"e6b24f8a43592581\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"84065392e4353f13\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"958e13c1250642d6\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"eddabd8eba47260f\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"9bd85fd78ba65800\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"092ed360deb6bdd8\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"00b05a46cda33035\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"d58a25e2a4d8f5a7\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"193c506b34f2d316\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"afd83166a7b6aee0\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"f6e2bc92856cee57\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"7b6a679acc5138f0\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"849a170c9c283167\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"66ddb6f467d7af80\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"53b28222c37a3ace\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"89e84de30e49001f\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"f04f7e50ae4d6d46\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"b4cf39ed469c031e\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"ac8409a666b1f043\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"063fa6de5eabd504\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"fbd34d15f8459bd0\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"23614694e37ca3e3\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"0568bfd188694eac\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"a645a38e314b0ecb\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"fdfb48f19f5b1f0b\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"b63acf64579e8359\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"5ef24260c9850f00\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"5eb4a286c54b49b2\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"0ab2213475c41e81\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"6a702a1beddef55f\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"746d265c1ade136d\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"f388c53c631dedef\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"d13688702d65758d\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"aafe1e54023c426f\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"e09f6882aa5165f0\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"d5e8264f136a8a6b\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"63d57ca2a5f6f019\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"7fbddc47d311dfbf\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"f7a8c27c4b8a0402\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"8a02ef363327de33\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"4fc80e8745afcada\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"e575b1449cb8a035\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"bdb5350c3a65c335\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"6be01a7d3df989b1\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"2da2c2a1918b834e\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"2f0a4765353d7e08\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"98f1ef414f5335c5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"a87f8cc57ed6bfea\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"bf3520071b3ec3a3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"aaccb93416cbd63b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"b10a2d5ac77e886e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"e6c5623bcd409e63\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"e4f42d62d296c7e6\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"6f0e5b7fa2e6e485\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"cbb88f7432ab58ef\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"729da392b4090dac\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"02acf36eb6bf633b\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"0894ab89e00458db\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"87cc9cdda79bd181\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"9937d0a2fd89c788\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"f00f5650af2ddf3e\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"cb899b2541463ae2\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"f7951e428ace5b8a\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"da2547a90c562f5b\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"20fe8049476fec5e\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"724ccf5ccaadebcb\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"c408bc11068a8cad\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"8c397c6e0e86332b\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"f5a2f40c15652b50\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"663f9bd2f48bc207\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"c646e81d45647864\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"bdc2470c9dd8d395\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"6e968cfc402ca4b9\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"1182cd396a9e93b2\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"9af93b409cdef394\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"e487a76174c4aa3c\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"9b55ef600170c1da\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"270f54ca80df11ab\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"970b081e6619bc01\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"52ee75acb6aedcb3\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"9cb1d28224d2cdb4\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"f1b1d8ada4061be1\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"3001b7a38e67e8e1\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"3f3cac0f794399e4\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"fd6de6bd3966a880\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"cdd19c1acd089bfc\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"17a039e06e6e97f1\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"193dcee60b10d1cf\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"1efc4a06edd4afb8\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"625dfc252815a5f8\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"9df58f768962ed88\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"ccf7b5ec4ad28ea2\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"083ada6a9e56119a\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"9d665687aa1242ef\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"0af478e3dd13a7c3\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"712da9f466415d88\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"35ff67ce8e19034b\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"c72da51db322e776\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"ff1485d17cef11ff\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"aaef59a7084484b8\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"27832e54608c653c\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"81c5561755aa3fe4\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"ad48ca39c5e5a588\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"10e68265eda087e8\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"fe28098c8217dc5c\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"6fe58a4ddd5bea9b\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"86fbbb939957f4cc\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"2e6bf40d7f244471\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"4723818156752cf4\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"796c8d4f5f9b13a0\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"9438dc0695f2badd\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"aa4a6523351d1472\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"60c62e1c02c0f580\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"1e90f1f14ba58377\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"3a49c7e14f931349\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"56a7e342f5686457\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"2e88238c051e2747\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"37686447b477f2bd\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"e8068edfd70773a2\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"a870ee50824252e3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"0b0edd463b513431\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"7e3efd25c0849570\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"e4e60178d39be103\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"d7ba9aefc1f01941\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"84fc7fdf12df2fef\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"72860d021ec528b7\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"b097fca0e091c5d6\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"3e8f4ab2def8561e\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"846b212a1b3f2f74\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"6db444c157508235\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"3c9822d6d9268a97\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"dae7c86aeae82e9a\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"912d6929fbea440b\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"82f925ca955ee202\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"9bc2221499ed6f1f\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"d9458039b753a49c\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"f23255de6380c5bf\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"1d05de566875c146\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"e4b92955502c4cf6\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"ee0eea83f4759ab4\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"17178c4048877643\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"1d906bf6ddf11ab9\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"2a8ba2cbeb27a53a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"029b5d403df4a75b\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"3493cc098901c9af\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"1caa2c06b954c062\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"3f64275d8357b947\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"736f57178aa38ef6\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"02218f7ba06ffbcd\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"e8b67211f6b87d69\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"795578cf4c682fb8\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"bf59e1c2aa62596e\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"6aa68950463ae723\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"e8b4657115532b1a\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"ede44f493254f77a\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"9e8f9f960b40460a\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"071562c6770d9908\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"9396999908241e9e\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"6b389a4f071c0cda\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"fb4c7f8ef0fed1f8\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"5e933105e6763d74\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"6137163e901eb817\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"af03e065a136f876\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"2047f62bd1008060\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"9bbe9c5fd5d02f87\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"76165ab9db64e9cf\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"4d96e0779ce662e6\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"81f35abd5c79fdc3\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"7a02e275b1e5ce2b\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"567533ed4573709e\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"a82dcc50d47dcc75\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"1150a669eabe42ad\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"e33fabaa6c883d63\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"280919051876e402\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"f6ed34607daf47d6\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"be6bb62d909d9ae2\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"bc272ac26bb895a3\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"ec92b80fbee8906e\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"5ee4271eb8c82c62\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"1b5499bb4d331f60\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"396040c277ae537c\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"e56818d3ba5d5ca3\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"6542323c17e39e31\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"cbd2a1cdbcf46baf\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"fbcc3a869a9fa881\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"6343cc387eff7253\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"17603ef3d9c53c5f\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"c3f5c244efdf8db2\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"a5f40d7e9ed50f69\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"22f582c20cb15188\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"cc79c2440ecfeb8c\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"d30a9995fa4e3760\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"3d04349daba7530c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"29c8c99a99534175\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"eeeb33bd77ff3452\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"a4bfa3b02a22c246\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"882d15fbe4ec3a3e\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"9c82d750929ca3a3\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"85ef37093595bf15\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"61ca2c45a3d60fe7\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"04745eea9968ddd4\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"7e178619384e6ed0\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"7dfac1b436183980\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"981ede2553b4fdd9\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"5c0a2cb17b655a13\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"dbc3f0e367bacdb2\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"ebc2bacd928ec4d2\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"6b1ea989b2f651b2\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"2bcf749dcd2aa0e7\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"b94110242a462464\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"a638bfc7291f0bb6\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"50ed84f080a0a868\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"9984a5d908d0f5c1\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"8a530d1958fe65f0\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"cf83123e9d29d746\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"d9e46a40e8e1b0bc\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"21b0ffc7eec3adf0\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"fc7a06d70ec4e97c\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"bbe54fa40ac7d870\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"7bbb65655533d702\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"76925b3b97ed3081\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"1af5aeb95d4a0303\",\"/knowledge-medium/src/plugins/geo/index.js\":\"0b5bbb51bc405aed\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"f09e02072152f404\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"7d7a001cc3fe5041\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"3e05961403ff8b87\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"ab0c0589f32fa2fa\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"63209a10971d62dd\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"2c362a6b81017640\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"08c9e1de80eb875e\",\"/knowledge-medium/src/plugins/geo/query.js\":\"da1400da4298ce64\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"dc2c85cd3b5ff7ca\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"1e0a76a4664abf1d\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"2fd35f098beb4943\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"2f0440ba6e3639b2\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"0a5f7e918fd964d0\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"6af1743e94cce7e4\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"993abd32e49a1cec\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"b8e0140999121b26\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"cb6a903710e96de7\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d62170237e78d237\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"b68ea120982f642e\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"91643d0000077083\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"47de8a40137babd2\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8e8d307189440b71\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"e63e600588722512\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"ce6e61820fcab4eb\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"604dd29126aa513a\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"b5df0eccfb75fa23\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"a937fcff3be29fa2\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"b3117486ba7f7c98\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"9ab97bdea8ba3e71\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"dd1d0cfec8246a7b\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"7eb9915f47c0c375\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"0855463f9522e0bf\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"5c69b00cd74a6a0c\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"8aa159b9d3d84109\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"1572cfed2b3f2cba\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"cfcd26f4fa771057\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"07fcaba3ac4a7068\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"bd7acaecb84953eb\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"c1626d009595bdd8\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"5d861e6d75c97caa\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"1c064c5b7eb4fb9e\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"f28f14720fb0f110\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"a69af4e000a6db8c\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"a6349043e06e74e7\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"29c0ac773ec754c9\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"11147350192c1249\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"857ea1660b4830b4\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"be59ffcaaba7faa7\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"0f235e8004d772b9\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"02f9ad1efbda3b07\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"2f8f23a861c5d5b7\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"996d4e1f6dd592d9\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"780a20a371f28e65\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"69154e339749ec6a\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"e49d4c995489c62d\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"2ecd194b83b9c15c\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"d279d5f0e8ba6160\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"e2c9f6a1c56b53f0\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"f0f5aab7ee22fd95\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"67bc53b2837fc451\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"5d6e58fd70f12970\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"2b31b621374a3e76\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"34c6301213e37603\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"5b62e87d9ac473af\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"49f4ba722266c4d7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"6533e7babf3f72a3\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"3c61ec9c73db8110\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"39514d7498eaacaa\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"0c8e7ea23f11d7f2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"088fbeec6a66e4c7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"6c2602e14e9a8af9\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"68fb4b60d5b5ee19\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"1341bc3b677b32ac\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"591a99e497b00bb5\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"d0447444efc3cb2b\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"b360d1e1d6bc4e6c\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"50eecb5376926e21\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"31e21141ad42a557\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"1bb8c48ecb386e66\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"80cdde449d3ba30a\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"6fbd7593bcaf8673\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"1929357865a22857\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"3f2ac87c9dcce42e\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"578fe31fdf0fabc9\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"f9aca71c858220cd\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"a1fe09553c386849\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"29198b34f3348d5d\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"bbe01e0f83a4c5e5\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"49e0c29a9b0040dd\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"83d9e05425285b13\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"d4c376effecd88f9\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"495571e76537c02f\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"f229c213882ed078\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"2a1b5a69cd5f96e1\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"9ca9661a3e3c9cd3\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"a9c5a529e8b9e3c2\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"c77b1c2d2a414743\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"a44a0c04e229c762\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"0879af8b589785db\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"ea4fd8d095bf0fc3\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"be9b1e2e9877e2cd\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"b61b059e633b6b40\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"83584631974561ad\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"8c3e98ce851b4d14\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"674bb2474a998aef\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"828a46683f4f6a35\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"612da31f1b6906d8\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"24475d0efdc69dda\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"b44f8004b4ddae66\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"5681af749535b4f0\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"ccb19671db6cd01d\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"48aefb766cbd0c02\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"93dedcd7b3e6d686\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"afe3242183f4a681\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"95227baf69f7157a\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"0b4bf1507ae7d31c\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"2d56a6e8816574cb\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"11acd17e6dc7d2aa\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"f617ea2b63898239\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"1c69d2f798c9b628\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"e18d56a56b5fbc3d\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"2ac886578c827821\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"dcd7f8963f74770b\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"11b741478de8bc7e\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"4f43c4a26bf8f9a8\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"365b3853717081ba\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"db9a20db819af68d\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"5ea9197c00d58ce3\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"5f07f87ff2e308a3\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"ee8fe350564bcd4a\",\"/knowledge-medium/src/plugins/recents/index.js\":\"3a70cc2fe340ec19\",\"/knowledge-medium/src/plugins/recents/target.js\":\"1f0233df775e809a\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"794552e6d9b4a65e\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"00589a2b65bc6a15\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"f6b794ddcf3e05c3\",\"/knowledge-medium/src/plugins/references/index.js\":\"7b461a3649ff444d\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"7123fa7efaad9acf\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"5e8a12160233500c\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"e5ca8b5da6af176d\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"d590db053accca10\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"8abeac0c36211f10\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"a2b456d06e8d139f\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"acd992124fa6c0b8\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"79ffa636bff4216e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"d4058ef42fa94fa4\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"b6c29903f8d716e9\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"ce2100a6f6b7127c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"15bba98a4ed5567b\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"ffc50b8c2bfa082c\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"b2e07a898ef5c9ac\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"6fc1f873f868ee41\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"e3578a7f5762f487\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"ea85700c6a89f302\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"e00a2d159d990efe\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"9dab8b6f3dad96bb\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"0073077ad82d708c\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"38167e8910dd950e\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d7f5f5a469908e07\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"b41bdbdfc6a0e39f\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"2b0eca69c9e86349\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"23e5678926fac779\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"107ae228f82d9676\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"69de717495a27524\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"981d5ac5d3274188\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"0e341b8f377ab646\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"e27ade80abea96b3\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"ad003121516bf5fa\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"da6e761a21ff54da\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"c86b894d592a5f81\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"ddf81d3480edc61a\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"0286a74810ecf5ef\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"4f5b32503c7d48e0\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"84afc37e5a5b47e8\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"246c5319f5a02e65\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"3508e1565cdbe9ad\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"85a736bb0efc6d54\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"bf58c2c6155ad7bd\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"b60cd51c3555b1bb\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"09d599836cd81a9f\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"1c14b0f2ded12b74\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"a5018b79ab9c7bef\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"675254638db78e20\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"7e8e8b1640cbf280\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"bd41f0bee623fa11\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"67f7dcff36528f30\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"a1cb2881a1264515\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"f4b40e2189d0ad4e\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"270781c6852311f5\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"6b7e9d9a680cb683\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"1de441cb71833bdc\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c14ca741e5411149\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"ca87632dcbd715e3\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"3a66b7cdbc1598f2\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"0b02d4f6329e8269\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"00d6e4cc3cd0992a\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"084e004594aa224d\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"55d0b1987dbc82cd\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"f3652b1deba86b7b\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"5269d0a212416916\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"d783effde070e9b1\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"584aaca47ad72167\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"7498303ec7d494e8\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"17e9c5788729dba7\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"9e2d8de571950f75\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"9778ef6f36ddade4\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"0d855a972d3e7aab\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"03911826b3d3ed6e\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"ac703394912ef54a\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"e2acb9b86aad896e\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"39f16a84393ec7ea\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"ccd6c8158aaa9326\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"1e02fb0d8de41eca\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"ee7ab0e8783d5c6e\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"8bc735a7f942d503\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"e30fec6663a5e62b\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"1a443121b7543f71\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"08dd6c144ff0ce4b\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"ec803f538038bce0\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"64bdb170a5fc2f60\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"4b13fd8d1f7e2930\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"d1b46dcfc19b7214\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"4dec93e2fb5713fd\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"aefeec2e84a03184\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"769494bdf93b1723\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"42d5b614510b980f\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"26ac38546e19c8be\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"548da6b0521d92b8\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"d0473ee9ad890cd6\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"12c34164dc29c516\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"ec811f3d107a538f\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"8cfde80419b4edd7\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"8ed4921c752d1362\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"c53500528be818f0\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"34889ebf00f7892a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"26989820ce570e67\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"4ded9a9bc494b9a8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"d7210d0ecfa189e7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"a0289b432665d669\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"4b0cccd50a84e7ad\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"669813bab8ed94b0\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"437852958a9185be\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"8a2ffe04e954b7dd\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"c5c3243b41f688f9\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"8eea091f37d63102\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"7b79b82aa86076b9\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"d0c0354197ca4f58\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"09d7584cf6e8444c\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"5ebd4939a9b8fd83\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"a0732ac4aebb6bc4\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"69816b4c7e53c538\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"feb520115267c1c5\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"cc807c68267aa625\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"44106e2ba2e26fcf\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"90b1d5fcfe2e1b52\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"334a9d0c0d5991c9\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"07b506f8e8e5ec5c\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"644b85d0dcb1cc53\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"6f38819236f698c4\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"e6a91d1d82df8051\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"ce92939946587aba\",\"/knowledge-medium/src/plugins/tables/index.js\":\"631f62ba0fd8e067\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"b25941274dd3fada\",\"/knowledge-medium/src/plugins/tables/model.js\":\"9a373e057573e406\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"a7b4c9422daf45f4\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"7d117b1102b02b72\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"3fc23625f2bfb0da\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"6897562686333622\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"3fbfd3b93336ba3d\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"18a40ac67301cb72\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"2dbcc11a84ac97aa\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"f5ee4fb35a027a4e\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"9719165c0b9596ce\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"dc4d4ce4a0dbbdd9\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"bae5ca51123c7d4c\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"21a04c7192b1c177\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"2e66f368d11e2ed2\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"a81d6ff78e7ee6ec\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"dc2f4ecb15b35141\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"3241147ba57a9865\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"e14a72bb9bb5b90e\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"e3c68f5fe2fd2289\",\"/knowledge-medium/src/plugins/todo/index.js\":\"038a378ba2024ec1\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"edcae7ce907e2b0f\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"8abfa77b7224c64b\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"0d30f471bed7955f\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"09f12431cfb8b5b0\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"7c55f24dd0c5b678\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"c97aabcba17a7631\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"e06cbeddb4c2e1e6\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"a0bbbdf6700ce9e3\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"d6588821db203791\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"f182dcb1b834ea22\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"a6236e10b7373125\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"7d3134a7fa516d81\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"13726ca879061c03\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"943efd9a2cdc4fc4\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"8f8a0fb0d2f1e63e\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"17fb8241ce95f30d\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"3148b23e6b5bd14a\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"c5ba6f483801dab7\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"7d038b8fd7c79bc9\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"a9adae32251475ff\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"f486ba8ad7ee3c4d\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"b3b887852d2f3ad3\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"9c93d7ee85e14ecd\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"091f0d8e083f2f64\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"a620b4aa3d22ef88\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"465628f33de6a2c8\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"22260ee91692e18a\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"b4c6c376c9dba447\",\"/knowledge-medium/src/registerServiceWorker.js\":\"1e40bd4f26ae6535\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"f82f0e726ea5321e\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"e1f2b878b44b47ea\",\"/knowledge-medium/src/services/authStorage.js\":\"269119f4efc7ca89\",\"/knowledge-medium/src/services/powersync.js\":\"a5da6e2b79718dd6\",\"/knowledge-medium/src/services/supabase.js\":\"62104c552a2e13b0\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"e60ad772891cb2e5\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"9f18be4096739728\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"def5fb6ed168a61c\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"57d955ab73e925ca\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"b433f7eebb823d69\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"68daa1be62048aa6\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"4cd864b6be83b6ec\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"cab1aff69cd85cc0\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"23c964ddc80963d5\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"8a8cb17b9238a947\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"931bd429f1a1fb7d\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"636c7be86f922b47\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"3f5199b4feee51cc\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"383b7f146b468415\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"bcfd36a183d8cfa2\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"ee5a16cfdffe8805\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"adc7a7bbd59149bb\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"fd43be1e9869be20\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"4331beba9a79db4d\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"46345810e71d6bd1\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"a81191935d4bfc53\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"6374f91234b6ba07\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"5ff5f0667448de3a\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"47fff3d84bd28401\",\"/knowledge-medium/src/shortcuts/types.js\":\"30e7a47c3e6a8e65\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"c63ca456a5eec66c\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"d09cc96a12d0f805\",\"/knowledge-medium/src/shortcuts/utils.js\":\"c04b0e2903e5e164\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"68ef4a0500ea8c01\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"da28798330d9b567\",\"/knowledge-medium/src/sync/byteTransform.js\":\"a29f0a7f160e5761\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"523b84ab54474057\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"8b699fa4d93bd8b6\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"733c7e960c017a9e\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"7b7264af8c0e7114\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"7881e9cdd9adcd89\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"5327e3621c0539c4\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"de946f238a42a2e8\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"cc159f87182d769a\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"bc6494ea68310c6c\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"f9401a39df31725f\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"b78d1979bb78038c\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"d451753da3448914\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"79939f98c92a2688\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"85fd35dda516a084\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"ee3a3f2432b694c9\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"db7fbbaa6a147faf\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"6c6b098336273ccf\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"5dc0c91d018d4a54\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"0475e7ab7979d2ce\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"35ee56642efe44d2\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"4893d62c527fde08\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"7d8f326424525617\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"4bbe6b4744c42d52\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"7edf733343dec8a4\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"1b57ef28647068c0\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"d55b51e4453957eb\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"8713bc73cdca3c96\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"65cf5517f4ba7d0a\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"b8e3e3d9f98846bb\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"d5618de05d6f1181\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"97805ab1dce9943e\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"18f0375d9dce943c\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"541354de7c2cc220\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"9ef8f6f1dfd5c526\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"041460beca720dcc\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"943e676b9a303ed1\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"7bef9675b0ebe7e1\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"0b9b27831ff2dce1\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"e7d46817e19ba5c5\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"265f5a194eb4c37d\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"6db86717a87ce74b\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"132b16a03a11c22d\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"b67214de4032ee71\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"da9239da7a2e55d2\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"488ed4295e2a1e63\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"41452432bcba504c\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"8cd2221da0a9448b\",\"/knowledge-medium/src/sync/transform.js\":\"d62fa0f847301189\",\"/knowledge-medium/src/themeBootDefaults.js\":\"a289df02085bfa04\",\"/knowledge-medium/src/types.js\":\"f163447944b4faff\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"d7b10cf9514f4576\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"958b94900bf67c70\",\"/knowledge-medium/src/utils/array.js\":\"3fa358cbdbc747b3\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"4d7a42d7a7144239\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"2184a2662d1de82b\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"f5139d3ce32b0ed5\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"52ae2e9a27a8fdcd\",\"/knowledge-medium/src/utils/callbackSet.js\":\"1b18fda5599eaa93\",\"/knowledge-medium/src/utils/clientId.js\":\"4f049101e61f14d2\",\"/knowledge-medium/src/utils/codemirror.js\":\"1ed8ae2512990ad1\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"24c811d87664e79a\",\"/knowledge-medium/src/utils/copy.js\":\"bd8435d0823bde78\",\"/knowledge-medium/src/utils/dailyPage.js\":\"2ff6f6b95bebcdaa\",\"/knowledge-medium/src/utils/dbForensics.js\":\"277e511e42c34b32\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"0a88a430e4374a80\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"d62a160a06e1c800\",\"/knowledge-medium/src/utils/dialogs.js\":\"fd252af7eec22f6e\",\"/knowledge-medium/src/utils/dom.js\":\"37c9610a3c2c9480\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"a4b46d058b07026e\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"20d79421da662d42\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"f1ccedef3cc492ad\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"ae571e9d1b3ef555\",\"/knowledge-medium/src/utils/flipSlide.js\":\"4b8a973a12b63a43\",\"/knowledge-medium/src/utils/fnv1a.js\":\"c6fb501677d49312\",\"/knowledge-medium/src/utils/formatBytes.js\":\"0797ee54391e948c\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"855faa4cf0e02e28\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"4dcd591308fede53\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"991bade1a6067d8b\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"038cca7aebea2ffc\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"10abf4ce96678e9e\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"3306c198afc5ffa0\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"49a5712dd48163f8\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"e070be0bc07e7d2c\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"f9c0c11d3a9c7a88\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"9b873dbeeeb0a35d\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"d95830ab9baa51ba\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"8774be9152b45016\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"d21642b2a64c12b6\",\"/knowledge-medium/src/utils/markdownParser.js\":\"02270b1628f3883d\",\"/knowledge-medium/src/utils/memoize.js\":\"e5e182a4f287b7d3\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"530cae667e4a4602\",\"/knowledge-medium/src/utils/nameList.js\":\"b7db83f2e8b1f5f0\",\"/knowledge-medium/src/utils/navigation.js\":\"d7237d836bdc0d3f\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"64663c07992fcf63\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"029d36315591f940\",\"/knowledge-medium/src/utils/panelClearance.js\":\"8d8ec4478c9534ad\",\"/knowledge-medium/src/utils/panelHistory.js\":\"fa6b7a67e4d4d512\",\"/knowledge-medium/src/utils/panelLanes.js\":\"2155fce362ca15bc\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"f4588de31f23e3f3\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"3d5077787a9d9959\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"5e89b5543afc1141\",\"/knowledge-medium/src/utils/platform.js\":\"ca537c6774401c75\",\"/knowledge-medium/src/utils/pluralize.js\":\"5431b0dabd6b446b\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"9d2290de586e2668\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"5ab53a3b3b0b6d8f\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"3e2f6bb0080b7bce\",\"/knowledge-medium/src/utils/react.js\":\"bbea94ba5ccea9b5\",\"/knowledge-medium/src/utils/relativeDate.js\":\"03315ccd08feaa66\",\"/knowledge-medium/src/utils/relativeTime.js\":\"89762a4235dca886\",\"/knowledge-medium/src/utils/renderScope.js\":\"417a6cd0126bc742\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"eba4535e34abb994\",\"/knowledge-medium/src/utils/routing.js\":\"f943b4fb58b3ec23\",\"/knowledge-medium/src/utils/safeMode.js\":\"9882b8c342d7ac2d\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"47de2c4993e177cc\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"abe9faddabb7952f\",\"/knowledge-medium/src/utils/selection.js\":\"e65f915ca55fb55d\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"637bf56c1ca9e183\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"61a204df923f64ec\",\"/knowledge-medium/src/utils/state.js\":\"7ebcf55ddf40c628\",\"/knowledge-medium/src/utils/string.js\":\"e01707bf09dcafd4\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"7b1af158d4fa8b72\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"10f336ed4c87d98b\",\"/knowledge-medium/src/utils/toast.js\":\"8144c7c6aa68bceb\",\"/knowledge-medium/src/utils/toggleStore.js\":\"6428f0ce82384a39\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"84827ee300be6612\",\"/knowledge-medium/src/utils/userActivity.js\":\"b4ef98d76cc3df27\",\"/knowledge-medium/src/utils/viewTransition.js\":\"e7830d97e8a7cdff\",\"/knowledge-medium/src/utils/viewport.js\":\"ce163f1298736671\",\"/knowledge-medium/src/utils/webLock.js\":\"da0766595f4fa8f5\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"ef75f5b22d1c6f5c\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"236d2710feed1262\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"89ff4e254a384ddd\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"b9059a42bb13e5ca\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"cc11b72ca9bdd0d0\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"71247ec330a596b0\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"372f9ddafaaeaab8\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"fd6cacd21bfcb0d7\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"e489e1398666d1eb\",\"/knowledge-medium/src/vendor/react-dom.js\":\"3b7304209978545e\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"0bd743bb9ebbb6f7\",\"/knowledge-medium/src/vendor/react.js\":\"65600c00cad5be27\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "77ecead89a41-9fca5c5b",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"d5752df2910963e6\",\"/knowledge-medium/index.html\":\"d5752df2910963e6\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"a58bda12f5404960\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-D9AeE1DX.js\":\"95769151226a3d67\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"28e23fc9c34e4502\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DZh4tL3G.js\":\"1d9a2140279ed22f\",\"/knowledge-medium/chunks/FacadeVFS-BBmYaKYf.js\":\"52b23a13fad41777\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DQgOG_Ta.js\":\"f0676df02b9b04e4\",\"/knowledge-medium/chunks/MemoryVFS-DMgpl4zF.js\":\"145fe15c46d3f9e4\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Df82vm0-.js\":\"0da869bfe3d6d871\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-C7aX-qFg.js\":\"b3d2b25eb81e20c2\",\"/knowledge-medium/chunks/Preview-BfJA5B3R.js\":\"7748b134d204980f\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-zhWVw3T9.js\":\"3525ee8c382ef13a\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-CYQxxsqc.js\":\"9d9e5d42d5000875\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CNuQX1l_.js\":\"31720f6ace5421c3\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-B47r9DdG.js\":\"af13cfaf16dd2697\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-9tsGIVVK.js\":\"467103abb09cafe3\",\"/knowledge-medium/chunks/react-BEN3cONg.js\":\"722ff0d48f8da734\",\"/knowledge-medium/chunks/react-BcZJY-vt.js\":\"300d581e47dbf029\",\"/knowledge-medium/chunks/react-Cm1hfFZ0.js\":\"4cd0a7d8a4039a8b\",\"/knowledge-medium/chunks/react-Cnk3LfU6.js\":\"97913b86b98ae6c8\",\"/knowledge-medium/chunks/react-DKY5TXZZ.js\":\"f2f94f286fdadfa6\",\"/knowledge-medium/chunks/react-DplG5OkQ.js\":\"88231d399f10aa73\",\"/knowledge-medium/chunks/react-DslPkicC.js\":\"122542e12920b45d\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DW5l5WOA.js\":\"7f68b97c8bea09f9\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CCmWQG7Q.js\":\"54068a5f5093b705\",\"/knowledge-medium/chunks/react-dom-server.edge.production-ClAjsjzp.js\":\"654d8e207bd4238e\",\"/knowledge-medium/chunks/server.browser-C8uuwEok.js\":\"ab0ac879a6c2fa86\",\"/knowledge-medium/chunks/textarea-BVGuXpo8.js\":\"d4bdd364e9762a60\",\"/knowledge-medium/chunks/ui-hM62xKd4.js\":\"79ae90921b72abf0\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"5ec369ad6b07d973\",\"/knowledge-medium/src/appUpdate.js\":\"4f4bd186f8c51a58\",\"/knowledge-medium/src/appVersion.js\":\"1dac323d9fd0c5fe\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"753f355d3938736d\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"9fe4f560197278c8\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"b9bad60d4e047936\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"6b666867ed073c8f\",\"/knowledge-medium/src/components/BlockComponent.js\":\"cb679fdbff4d4ba5\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"f781780409a800d5\",\"/knowledge-medium/src/components/BlockEditor.js\":\"abd5fc6fdd547ccd\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"9fa18235a97adac9\",\"/knowledge-medium/src/components/BlockProperties.js\":\"5f210537a497be10\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"fcdf4080dd1b1dda\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"ed9273f8095e7217\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"7e9f3505b75ae7ea\",\"/knowledge-medium/src/components/DividerHandle.js\":\"66031f5c59d106cf\",\"/knowledge-medium/src/components/DraftEditor.js\":\"d1600ae11ac94c42\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"569d36f0b8983d10\",\"/knowledge-medium/src/components/GutterPill.js\":\"f63fd3575ba8d85d\",\"/knowledge-medium/src/components/Header.js\":\"9ff3b92d7de08450\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"37399a170378108f\",\"/knowledge-medium/src/components/Login.js\":\"7682bcc002fba7ce\",\"/knowledge-medium/src/components/SourceReview.js\":\"f5cd66db5db08951\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"045c518425febf70\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"a6477027f7e6ee92\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"fb10a8ff206c95e5\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d41eaf2b65f0d570\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d949daa407e868cd\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"74aadc0596b326e2\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"becf686f31b9df26\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"e88cab85b0617195\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"ce37d6f1f8e4480e\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"2230c275e46602c3\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"d2e536de6e989579\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"58aa37477ec71198\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"b50ad29717add8fc\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"b9f84b59cfa8fde8\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"a49e56b76d523d4a\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"18169b0bf8a93e6d\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"b0bcf11566b7336e\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"6ac8a36c40551a10\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"8680ea8fe43c6d71\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"a929b1bbb9c89c3b\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"4630b6373b4b6db5\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"71ec0d42249a598f\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"1a517523103239b9\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"9f9183465504da29\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"f3bcc49e777d8b0d\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"122a8d30dc862522\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"5282e573fc131e14\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"f88bcafc3c299ae8\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"4b6158b1870fca1b\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"a8764e5fae7ddddb\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"c9c6190b1be08575\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"4008a3bfb7bddba2\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"5597628ba2c07abc\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"1e1a01eb331faafa\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"125c6c919b86d60a\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"e755656aa108ad0a\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"af04017eb4f97e58\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"100878894b5d5822\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"8dc9cf7c68210896\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"b291bc3756a64cda\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"de08d95cdccef80d\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"2f3c8175347a2377\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"42b911910ff79087\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"27b0af70fb71c142\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"c6f7a44b30a7804e\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"c98c411e7f8278aa\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"2b3e5ef050da4d73\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"fdf79dfd7d3f4621\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"c9de4521c0f2834d\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"5d5d9949e6c518cd\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"24ce4a3bbc299fbf\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"57b96e2b2bc1804a\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"ac5e95dd79d3a51c\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"ae0d3067812ffc35\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"d6b5721407955b8d\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"27d9319319b08746\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"f8ac8dbc4a6af374\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"8a453ea9743303aa\",\"/knowledge-medium/src/components/ui/button.js\":\"3457536b4fb16a65\",\"/knowledge-medium/src/components/ui/card.js\":\"41147770380aee40\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"e74a75a31dde257e\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"b53e7f9a437925df\",\"/knowledge-medium/src/components/ui/command.js\":\"82b3ab821d94d572\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"b5c0ba605ec59669\",\"/knowledge-medium/src/components/ui/dialog.js\":\"193bd9920449b8ff\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"e2f6a1cf932be7ab\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"eeb2ee9f326f11ee\",\"/knowledge-medium/src/components/ui/index.js\":\"06737a89eb16dd9c\",\"/knowledge-medium/src/components/ui/input.js\":\"a7a07472511c9e91\",\"/knowledge-medium/src/components/ui/kbd.js\":\"ed6264b5151e990a\",\"/knowledge-medium/src/components/ui/label.js\":\"b588c31ead4bb1b5\",\"/knowledge-medium/src/components/ui/textarea.js\":\"4adc80704ecd9142\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"220a8bb3be104381\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"58b7288cb474b83e\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"4c6aaaac2997303e\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"dd8234870c423b0a\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"8f5734fe5fc45551\",\"/knowledge-medium/src/components/util/error.js\":\"fb8bafcdbe9b91f3\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"bdee6fd99eb7fddf\",\"/knowledge-medium/src/components/util/suspense.js\":\"7a8b467e36095cbf\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"92316cdf194ee099\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"4c10ffbbf4bb2d33\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"9849db3e1028939f\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"ef5fcbe79a856f75\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"059ca02840b27952\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"2b139cfc83862ffd\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"e96209ebc4299a0b\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"7e5095443dc1a71f\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"62a3d7e087210f4e\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"95c305d18fdfd82f\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"43b1fc3359889b2b\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"f1fa28c09a88d6ae\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"e9e865b9b20de14b\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"4bb054dd7817f4cb\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"ab0ff944f19ffa0d\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"c8a6c77d35eaca8a\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"ad5eea69bd439ec1\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"7d6130fa877b2507\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"d75da4a94623ef20\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"faa77196f24ddd5b\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"04e5a9d5c9b24117\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"6b8262d3b2784d50\",\"/knowledge-medium/src/context/block.js\":\"598327c09aeb7541\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"289df07477e53858\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"e355737ba86299ec\",\"/knowledge-medium/src/context/repo.js\":\"f3c68d2c916c01e3\",\"/knowledge-medium/src/data/aliasClaim.js\":\"63521d48b21a8c63\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"638dabc180f7f93d\",\"/knowledge-medium/src/data/api/blockData.js\":\"8e7c8e638c7cf9f1\",\"/knowledge-medium/src/data/api/blockType.js\":\"3ac93f0d866dbcc1\",\"/knowledge-medium/src/data/api/changeScope.js\":\"5202f788270049c4\",\"/knowledge-medium/src/data/api/codecs.js\":\"169883f6ba661d03\",\"/knowledge-medium/src/data/api/derivedData.js\":\"0cc3311d99d2e600\",\"/knowledge-medium/src/data/api/errors.js\":\"d6b270f6efc81b20\",\"/knowledge-medium/src/data/api/events.js\":\"c74efaf7b39399d9\",\"/knowledge-medium/src/data/api/handle.js\":\"3b9e9eb10a5f3a2d\",\"/knowledge-medium/src/data/api/index.js\":\"9c72689248b3ed46\",\"/knowledge-medium/src/data/api/mutator.js\":\"6e99c0c94e58b578\",\"/knowledge-medium/src/data/api/processor.js\":\"50fbd414389e6b28\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"0ff23cf3d9f69e38\",\"/knowledge-medium/src/data/api/query.js\":\"95d55b49041ebb59\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"2dc8be7df98c6a61\",\"/knowledge-medium/src/data/api/schema.js\":\"3b9e9eb10a5f3a2d\",\"/knowledge-medium/src/data/api/tx.js\":\"3b9e9eb10a5f3a2d\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"625906bd51433184\",\"/knowledge-medium/src/data/api/user.js\":\"c2cb83246f3d2060\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"8ee16c919eae250b\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"98a6f147ab6075ce\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"1b1be98585a24773\",\"/knowledge-medium/src/data/block.js\":\"24a74f537336e017\",\"/knowledge-medium/src/data/blockCache.js\":\"1ef26aaa2177e12e\",\"/knowledge-medium/src/data/blockId.js\":\"b53c48301b967520\",\"/knowledge-medium/src/data/blockLiveness.js\":\"8e0f25888162ed91\",\"/knowledge-medium/src/data/blockMerge.js\":\"8bee2a8c6ae3a862\",\"/knowledge-medium/src/data/blockSchema.js\":\"c696c764bafc8ed5\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"3e88e79db28cc2a8\",\"/knowledge-medium/src/data/blockTypes.js\":\"d12c647e2c6da2cb\",\"/knowledge-medium/src/data/childrenView.js\":\"33a1ad3b58d5afac\",\"/knowledge-medium/src/data/clientContext.js\":\"30c8284822a016b1\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"d3b9bd4ce0b4f1b2\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"fc9b59f7f1d426fa\",\"/knowledge-medium/src/data/derivedIds.js\":\"7c2a2a90f5da2cc8\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"aca129377e21d822\",\"/knowledge-medium/src/data/facetBridge.js\":\"ddf15a0421b52049\",\"/knowledge-medium/src/data/facets.js\":\"3c867186dbfc810b\",\"/knowledge-medium/src/data/globalState.js\":\"9e7d8d5569e0b0f5\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"6fcc62584a4cd965\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"841b8c3750a8a9fa\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"a4340c6a7a319f39\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"67897db27dc53b56\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"71d089d9ed40a95b\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"b8087e700233a38e\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"77bba112da6da28a\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"badec909917bebb0\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"72b340f61de6a1a5\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"283417c334ef6aea\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"194c0b527f50ee61\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"81fab3d4a782ae25\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"48ac95515151f608\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"1b7ca0404f0a43df\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"7b99b8599e60d394\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"382b7f43f0eec609\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"d52e07eec3f2ea42\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"6588469b9f050217\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"dd786a358ec419af\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"b35d64c114df9ecd\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"4239e02722faff9b\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"5442d19bd4f0f98d\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"d080b650c730c20b\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"4fb62a899461cfc8\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"d164e7c28f6e2555\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"87a10311a09ac6f7\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"9e0e3b356ac19bef\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"58be715e095d1861\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"fae87b8ee6755087\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"f63dcec866536dfa\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"af1f64a7475fbaa4\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"2b5993a2e1f7864e\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"bead1bd15d873a5f\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"8dde6013a3cb9531\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"9a0b9ac6a66586e7\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"5c218df57c888948\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"06a8266833300e81\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"20579611f0284250\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"08ca43e6fad4c843\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"59725895ab5df102\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"63e3c474766c36c8\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"527fc29aaa09e20a\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"9117f5523cd602f2\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"809cdd7d0bb0e358\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"6370fc2fa3be52e1\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"59846c3188568558\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"f27ed68bf739d598\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"824e7622b65ebfc5\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"9f91affb5ddc33cb\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"0a3c172663bf5645\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"9070ef4de2db604b\",\"/knowledge-medium/src/data/invalidation.js\":\"70f2f3b76819b469\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"e586c0dd6d01bfc0\",\"/knowledge-medium/src/data/kernelPage.js\":\"82cb81a222e1be43\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"13924619c7a58275\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"7b79925ce4bd26d9\",\"/knowledge-medium/src/data/localDbStorage.js\":\"cf9ebc45c76004ee\",\"/knowledge-medium/src/data/localDbVfs.js\":\"5ca97595763ceca6\",\"/knowledge-medium/src/data/localSchema.js\":\"0286dc093ecb45ca\",\"/knowledge-medium/src/data/maintenance.js\":\"059c287b72a60e52\",\"/knowledge-medium/src/data/mergeProperties.js\":\"a71d7c9b38fcee44\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"93e0c679f6f70f34\",\"/knowledge-medium/src/data/migrationsPage.js\":\"f319128c4b4f1502\",\"/knowledge-medium/src/data/mutators.js\":\"148e892bbe4956bc\",\"/knowledge-medium/src/data/orderKey.js\":\"402691933773a40d\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"c11a7ecba64d2caa\",\"/knowledge-medium/src/data/outlineSurface.js\":\"29496fe8802e5aac\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"85915a5c2f2effe1\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"ccbd8b5f20699cb0\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"71613bb4a6e001b2\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"483b1b0922abc978\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"34f47d3e990cfb33\",\"/knowledge-medium/src/data/properties.js\":\"e8aeb7900ae9c73f\",\"/knowledge-medium/src/data/propertiesPage.js\":\"f39fbed2daa53d97\",\"/knowledge-medium/src/data/propertyChildren.js\":\"4a2f6d256206fb18\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"0e7b43af7192f071\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"601de3dda3bb172c\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"20610ac3c19f769e\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"5bd56f71aca2d98c\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"a114d479bfcede6d\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"3429a3153e4c8a08\",\"/knowledge-medium/src/data/propertySeeds.js\":\"6ee4cbd9ec63a62f\",\"/knowledge-medium/src/data/recentsPage.js\":\"0eb62c0a2dcdcac3\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"59c97ba3dc6d2714\",\"/knowledge-medium/src/data/referenceBlock.js\":\"66fe199e87470659\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"df9e6f2f16828d12\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"d172897d82384938\",\"/knowledge-medium/src/data/repo.js\":\"4fb44f349213740e\",\"/knowledge-medium/src/data/repoProvider.js\":\"874c0e5777c93be7\",\"/knowledge-medium/src/data/rowProperty.js\":\"1864312940d310d8\",\"/knowledge-medium/src/data/searchFilter.js\":\"77403436dc415714\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"f95e50ce15a8c8b5\",\"/knowledge-medium/src/data/stateBlocks.js\":\"0963bf004d46d01b\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"9ba3d7931b5da941\",\"/knowledge-medium/src/data/structuralInsert.js\":\"7a338e0e6575c70b\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"8c79b4cbe9016d22\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"bbb0c134a12f7019\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"da9376ba84291422\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"8a50d4185bcd36b3\",\"/knowledge-medium/src/data/targets.js\":\"2f49fe6d868b318e\",\"/knowledge-medium/src/data/typeColors.js\":\"d90a58427c67b870\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"800058c8f14e3edd\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"800b937a7e4b1774\",\"/knowledge-medium/src/data/typeExtraction.js\":\"8fb07b9cb214a15c\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"bb558213f82a05af\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"7ef99e77cc5c95c1\",\"/knowledge-medium/src/data/typeSeeds.js\":\"1a8285bd8c089251\",\"/knowledge-medium/src/data/typeTagger.js\":\"37f35b7231b6da6d\",\"/knowledge-medium/src/data/typedRecords.js\":\"d0fdaf8b33de998a\",\"/knowledge-medium/src/data/typesPage.js\":\"108b286d04611f86\",\"/knowledge-medium/src/data/userPrefs.js\":\"366b0fbf1b474d93\",\"/knowledge-medium/src/data/userSchemasService.js\":\"025598a7ba7a2912\",\"/knowledge-medium/src/data/userTypesService.js\":\"c4506681e1d80ea4\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"451284cc43409862\",\"/knowledge-medium/src/data/visibleChildren.js\":\"e5331718247f045c\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"888595b844e7d57a\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"42b0e83b1c71832c\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"02d4ce0f5a3a4145\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"be50dd7a0711ef6c\",\"/knowledge-medium/src/data/workspaces.js\":\"c0867aada5daf3e1\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"ede122eaba06401f\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"04af975e9d1f0b9c\",\"/knowledge-medium/src/editor/atTrigger.js\":\"5f4595aad87fe1f0\",\"/knowledge-medium/src/editor/autocomplete.js\":\"a749b35b2221c685\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"de3bd7420b9e3088\",\"/knowledge-medium/src/editor/contentFlush.js\":\"d16ce1993281716f\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"12b22c8515e5fc02\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"085f55d49f5ee582\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"567d3d8a37ff526d\",\"/knowledge-medium/src/editor/insertImage.js\":\"fde0bec1a4e7fc0a\",\"/knowledge-medium/src/editor/openReference.js\":\"4b368485264a7980\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"4d268d5732cc58e5\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"b9dededd8af43582\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"55a988014897f084\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"2e2f1f1fff65d0b3\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"6fc535bfb61ff1f1\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"7f5b740156f25efc\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"702d7867cd971756\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"504ef115080c3de7\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"f1562ea92da97b06\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"433366a6431b503d\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"ae469f46048c6e5e\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"515f810f05e37cd0\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"3311007de4a2fda2\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"1ab574fc40c9893e\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"7bf0a0746c00c709\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"25a0ba1dc42834d2\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"9fc65fc377ff1867\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"d45d1082676176e5\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"9eaaab9d49f501d4\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"42e7681e401a59b4\",\"/knowledge-medium/src/extensions/core.js\":\"1c0d7a5547836267\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"64cd3666bb46ef15\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"eecd9d327bd90590\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"315403fa6e237015\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"c0614541da7365d3\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"7989c707f649de8c\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"67edb3c61b5b7be2\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"8748572ae00ad3b0\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"de0711fe8933dc53\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"c9fbd0b30ef73f04\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"b002bb55419c2249\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"44b8f7f95b0d3366\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"d11c87a570ab15a2\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"21cc49e118866875\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"16fa80909362ad02\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"3fb18965973ca356\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"56649fb0fe445b76\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"c30601b1861befd6\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"3bb131408025f53d\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"88f2b8723f1b3219\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"e3a0fe3a74fb43a9\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"e79233a36518b4ff\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"b5560462ce8a81c6\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"792b0ea1613d281c\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"41f1706268093da1\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"1d9da532d9f827f9\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"879ea1b11f1650b6\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"3d8f624b917882aa\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"082f3850cae99b42\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"d4ec2417c5ff29aa\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"133a75b9d6da5005\",\"/knowledge-medium/src/facets/facet.js\":\"6dcebb20f4a978aa\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"86ed55186df0fab5\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"5ac878b9e7e32f25\",\"/knowledge-medium/src/facets/togglable.js\":\"55f282ec7e6cb476\",\"/knowledge-medium/src/facets/variantFacet.js\":\"41dfd2d85b586d39\",\"/knowledge-medium/src/facets/verbFacet.js\":\"395445d2b757669d\",\"/knowledge-medium/src/hooks/block.js\":\"28e1169e84d23b5b\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"fb23232c504ab823\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"63d713afb1927b46\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"306a99026f1bc26d\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"c58440bd54677cf4\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"2bccb93e581c590f\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"a9d6b1818b8f6b3e\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"72822f0b4c1a6ae1\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"073b4db2d6741183\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"1ce886df7305d526\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"ad7d3580917ae0e2\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"0bcafb22e1f0bdd6\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"a5e4c0ff5d7cdce6\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"f1d03fc8b8510932\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"6c570b583b86d08d\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"4ca9442097149351\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"fc725667764dbaec\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"d1cc6be9c896d688\",\"/knowledge-medium/src/lib/utils.js\":\"13c9a722d6cf942a\",\"/knowledge-medium/src/main.js\":\"57a521cc471d7eca\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"2c59b8c31601e89e\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"2bcf942dd25bc2ee\",\"/knowledge-medium/src/markdown/context.js\":\"68c3e13bd1952716\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"1dddc125fb7bdec5\",\"/knowledge-medium/src/markdown/extensions.js\":\"7d18b3af0b4d9ee8\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"b99505af0e851ef8\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"7d67f106b2cd2591\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"51785a206806629a\",\"/knowledge-medium/src/minimal-editor.js\":\"4a6a86213759fdcd\",\"/knowledge-medium/src/paste/armedCut.js\":\"96278b778f12e4f8\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"f4013495cfc820a0\",\"/knowledge-medium/src/paste/clipboard.js\":\"9a0d39f903672864\",\"/knowledge-medium/src/paste/decision.js\":\"1d4d53d1b48de8a7\",\"/knowledge-medium/src/paste/operations.js\":\"44af491930046d8b\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"82aa6ecda31a0535\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"e83246850024d9a7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"485660595cabef21\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"2192c3a426647884\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"92ffe0d0dbe59d05\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"88f9c02366ff4003\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"3f558a8af7db59d3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"8690b09ad093eb6b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"63492d3438e7ebde\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"baf41c5b9d1eae11\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"9d4740a399952f09\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"a1ae2352c010a22b\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"be88c1b3a573f63a\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"d8f3b565fd3283dc\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"e3980c57eaf08ca1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"03c97d43e1011cb4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"76e0c99efe2035a0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"9c878f286a3da959\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"6c2e09bc877b9a8b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"c84f6e3d22c371c1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"f467bdf5615f024a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"71e325358678e770\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"2fe498c919751172\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"6849bb6cb03c42e0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"c9d1caff5067f78b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"da19869d87d9bacb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"8e94880834fc80ba\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"d29714ad8b77a05b\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"45d205661f7ddce9\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"d5dce95395f37c94\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"64d025ed5de7f97b\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"e34c4317a98dcde4\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"f01c9e4743d8eead\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"ca2323f82ed27a92\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"1e19fc7d68ec7f4e\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"ac9c288fa1bd3439\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"57d9b35688ee13ba\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"779a83434ded6004\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"97453cd3fb749418\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"021cad125a8569a9\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"edf8f42b0e2f2efa\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"c640fce92bfc2175\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"6f6e33c4b9811f1e\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"be02f21d84bd8357\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"72bf89a1c098a974\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"6e57e2596f7acbd7\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"66885ae9e3adb46d\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"cfb75695afbb88dd\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"b44c229945a409b0\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"69616e760d6f3ab6\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"0af01a0f39f3bef3\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"3b01daeb3d16968b\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"67cf2db22222987f\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"377460106f4af43d\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"e60a3bea0d58f39f\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"d406343afb0b2067\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"4bb58429e80279a7\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"c52df8ec40baddb9\",\"/knowledge-medium/src/plugins/alias/index.js\":\"8b97575921d46a05\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"b2aaf72f0765567a\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"99a8670701f94e2f\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"9ba9a9aabb631d39\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"0a6f71a7ed96439c\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"dd1d5c212a820abf\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"96168c24159a7fcb\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"7b3b320fb3d60050\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"e28acbd9eb14b093\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"175a6c35e7857a36\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"5d92ac3f6c1394f0\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"7367058342ed62a2\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"6655412099aa1ece\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"72c3b0726bd3ab02\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"6ac63acd1168ede9\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"363eb344508f3e8c\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"504907e78157d02b\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"27b880a3daa19bec\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"0326e50b2e3cf357\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"0b2eb90db44c114b\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"5f75040343a21328\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"1ebe280234b74c0d\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"f5922665d5c6c8a2\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"3d1417686731c468\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"b902151f0012ceea\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"b24510c3dd97763d\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"f143f8dc8388c53f\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"651525c4726fac31\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"2cad7f4ec6d1c274\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"cdc4a4fa5fd4f922\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"559abe9afbecdb2a\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"08ebfb7e784f81eb\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"47a48302ca48e41d\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"41e17b43cb36a6a5\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"477776ce40d4cd55\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"4ad3f81c12cf85cb\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"92dcd0a89572cc99\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"4dbd79bfa2330292\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"afec1ab02e3ac346\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"8529ce6e4541cd4e\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"09a07c9f70eacffc\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"36b81d4a371b2ec2\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"8be6efde8c7b6ffc\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"fa66c13c12e3a81d\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"1bb8e37387a001f4\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"c615402461a4fb69\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"f67400f57762ea47\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"39d43fa545340da0\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"3b00d6b3a9784e42\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"d0f506c242661c02\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"22505f9a04130dd6\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"bd56de13e0f13471\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"e6eaf83d2f49d0d1\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"27baa1785a7e7b35\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"e266baa6688582aa\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"3d8f77df79ed3f21\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"18d8a6aef216b776\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"e85eced6e1f3e474\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"ffb90a6640ca449f\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"35213782e791cb98\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"15f91a6833c0edba\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"7936a7bf1fcc12de\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"3d95de06b72466c1\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"a70cb688ced071fb\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"9519bee7acb25580\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"295a00c41454564f\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"ff1efeab8335e7a2\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"8fe3e6130262e6df\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"2b97e82da570daff\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"f0fd44da4b3ec3aa\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"00a50d34c349ccf2\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"3b6af599380b4d38\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"8e01e6c086632c25\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"1b7874a0a0ee1622\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"ea8e2454c26e3b28\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"b395a43725b58120\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"6f98f9debaf88d4b\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"ea0181d94ef628cf\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"3da311baacdcc55e\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"d69e4852a6a6e028\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"f09cab40e11584d1\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"4a3d6d820f999e11\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"819ffbe492b7b853\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"d638c1b19285c95c\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"29cd9451308823c5\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"326b032963a845f1\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"747aac755a3f0297\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"7a0471285b8ea69f\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"d72d10305c32eccd\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"48cc3c6f12babbd9\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"e78231dc535f128b\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"6ade8a1d6b580880\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"bd7b1e5cc28ade3a\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"17640abc78b74946\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"6e59957ccb15d1a8\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"d06275c0b7494324\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"f08d3f15840adda9\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"5bc1d64c2d571723\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"bac9fee2aa43d5fd\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"5725a34c9ccdd604\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"40d6f47f344a120d\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"54c9a920e315e9ad\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e3e8e16177a3fcfc\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"2e5fdd751c0e9d76\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"f5045a425c6151df\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"ac681e5076030591\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"23c9d6769374ad82\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"974c022993517ae8\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"a33348e00edea581\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"5bee53a8a62d7ed8\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"765758d25587d654\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"1c0d0a659e0a4d17\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"df46abef400b6b44\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"6127af66766c62f4\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"c5c6b44535fcf8b4\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"ac028ada0cb4dd71\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"0b69f576cda63c0f\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"27e4362158ba5d2a\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"97af2d76acb5bd30\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"d2cae9118041df47\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"cc2f7f8c49e26560\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"4a7a47397217c4ce\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"a717071249ceea70\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"ed1f82011f0e3539\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"63c3bde3ee335630\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"36b41fee72cfff36\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"e3bd77b3f90573d2\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"ea005042ebcb820b\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"0fcef42562b76185\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"63be23484a3990c1\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"609c8a1c77ecd121\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"e142110fd5877f63\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"37168a847d6cea5e\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"07fa7f3a843abb06\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"43e70f41d6902ae6\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"2791be798cc6702c\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"0726d29772bd1a90\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"d2ae670c31b6b771\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"b49f17ce37a39f72\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b6af77ce733837a2\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"72b60052c7859625\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"dc78b95a157fde91\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"92020c993cb85b19\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"bb3181e93856b861\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"4cd00d8af0a68f54\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"eb743c29a4773dbd\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"4a116ac86ef60ae9\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"298eef5bc890e316\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"12329879fc0add31\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"f9f3807ca6ebdc00\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"104e5b3d9f8a4e91\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"5834ce2c6ebd79e7\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"20175548e2579dd2\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"5f7fb210f8ffa343\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"e5b93e6a7f8eea6e\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"082a63aadfdbd308\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"1e54321c27744865\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"e5b51851bd2ff9d6\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"939310213df72ead\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"b10692f3378c654e\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"637b7229b710333a\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"4176db057b40e423\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"3ac66ae0ebaa1a9b\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"ab8ceb7b94b8d0e1\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"38df600544ac383c\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"658a217206b1bff8\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"7db899ff88a10360\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"18b8df5684ba7300\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"d79d1dc09497847a\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"3205f43588ab960c\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"7a9e52d878129d79\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"5175a8e5500e0baa\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"2ab5726db5b94d83\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"e851ce9254627c9b\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"17133c2776eea256\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"63fc39bcc49abf71\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"9474f5dd814b30e0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"dbc89c86d40d8853\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"cd38a0d73337ea85\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"2d92ab8a15d345ae\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"952c5daabf438988\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"9a78c88905c9c163\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"0280e762c3bd5ee2\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e09d65a6d49bd491\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"54d51ec14c4e3fb3\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"3b8c3067125fc080\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"9bd978f2569ccadf\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c0b6a528c2fb05d6\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"4499a71d1b84d3a6\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"86d5a95b095908d6\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"510a4e5ad767ce0d\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"2a511d0de2164c72\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"3b5b1c3c7f75b4c7\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"a9f088b95faf3bde\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"4b6e3743f0755e1e\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"ff086d5524e631f2\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"0718001703a0ed8b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"4426081974b10e85\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"d582be4386eef8d9\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"4d92c0b564010993\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"dbb8dcba6ebee4f4\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"5e8e036959168ea1\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"5f3c7a107c634570\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"63e190293ecaf367\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"df06a29a9d2d7b95\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"24a24a2d23a60516\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"6d6998a8807a9cd7\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"8b55006cce31926f\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"33cabfea30d98168\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"a5a81ec009b48504\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"5e970642133917e8\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"b9c922c036a2eeda\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"9828aa1236b9bd87\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"ac40b4d7bc4a1b55\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"bbac8404dfee9bc5\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"0f37c3e3f448a438\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"f68d3bd76acb1d6f\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"6dbfbfafa5d3ead6\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"a272a6cb8e23c50f\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"4ee62ccf7df45ed5\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"f9a2df4f6edb6365\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"43e3006ab02c8adc\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"96f985a08bc35273\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"a5969d14ef1e1237\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"9c9630eca31d596c\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"8c0ba6b3cee25706\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"f019106a28c18b00\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"2ba26e5269feea2b\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"2cb909219c83466f\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b47553759f3be477\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"13803a4e2000aff7\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"29272658fe38700c\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"9789ae265f2ad677\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"f94b8a2fbc9bf3fe\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"e1c9369d7d7661e4\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"4630d8745eac5255\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"348ee46f77c5a30b\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"be88ac526a9afb8c\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"9e525113c1d1e716\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"a9569e42259f09d4\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"0250bb415784b739\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f36b56f9053f906f\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"d8456c61a52d16ae\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"8108cca3c7c095ba\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"f1c5bc44d8d08c55\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"b6adcbd04bb03e2e\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"829e81d3a4286efa\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"45743d6114210c14\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"286d327bb1d0c9b5\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"3f878d6865d186c8\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"decf57343c452fc4\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"30892a1827d41e68\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"490cb1d9e3068156\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"43f9455e64c54439\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"3c5a98a7c99f6372\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"4cb0dbf07daf8ec5\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"30ff32e46621d6ac\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"8985941dac58c28e\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"254bf51d73f770ef\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"a245db847d901097\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"1a4c8242821936e2\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"232dc507d0c3aea2\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"73e3e30d8b3a3009\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"e38b8ff7d2ee41b3\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"0415dc15a1cdc34e\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"0e5c1e243c114c44\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"c4e5c5085ad3e49f\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"97f9eb6aee86ce9d\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"49f9b1728713994a\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"98ff59ee734b71eb\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"4769aba33d3ab15c\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"45dab9fd73e09ae5\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"eb5cd1e5ee7a3ba5\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"1d69907aa613d8a7\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"1cb197229ddd2561\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"be7a9aeb091e9d3f\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"1bde35d14284541e\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"422c7e15018e47f8\",\"/knowledge-medium/src/plugins/geo/index.js\":\"7ab1b1b18f1a58b6\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"99a4864128fbc561\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"fe58180b39b00b72\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"7a5fc1a6039b9367\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"91cc1e44c64dc56b\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"81299a96790577e4\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"ee28ae27fa67f958\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"d1d6126511a05262\",\"/knowledge-medium/src/plugins/geo/query.js\":\"648a875944bb1e2e\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"4efe11613ee934c6\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"1a7d4622e2a4f22e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"91045bf86a6c5905\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"ad72ab8c1f4ceb45\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"6d76d262a70cb3b3\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"3273779f310341cd\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"ac8b83a88baa7e2a\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"02720d3593af68a5\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"aaf28926b7c297ec\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"970d731aaaef71c2\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"2ca355f227464a8f\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"291a3b93412e5aed\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3aa2362360ea814f\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"07e91a84628de43e\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"6a70d96a7c0be81d\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"67913798065efdb9\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"e4b6d9084c0d8e45\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"90a2fd4de1fc9651\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"3e80144ad80fad11\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"451abd6bda430ec0\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"788bba56edc94123\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"4f6c1743425e02ae\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"74f31c45026b1ca6\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"2f0335870d263a27\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"6d1b7457550a29a4\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"1f4206f975653bf5\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"7b61a8086a91bbdb\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"4a82cb17b1769152\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"94297e930df03913\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"43214d45fdee934f\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"230cf49b6ef8559d\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"6fce795309ec84c2\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"379656ee429923fb\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"3a63f0381430bc13\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"5d657e6ce1dded31\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"30db34a53a226f1c\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"c491a4c02c5f51cc\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"8ae783174994b920\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"7ac18fc4ab5cd30f\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"27868879b466d911\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"21c890622980971d\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"2ffd90b62f59ee6a\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"18e984e22819dbc1\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"bfabeb81b256f752\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"0a6fe46c64866e9c\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"627eaf17be208c5e\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"61a28b6d237dca39\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"3916094484a07e4f\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"164b6c4ab923817a\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"a6b53c56d8ce1391\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"9e0e13c00a657f9b\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"50eeb0f878622fb1\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"ead45b319088e081\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"cd23c46f25c8fd24\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"d64f6fb44cf48182\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8536707d0a1e830d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"18ccc2e0b9adceb9\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"e784534ce6c1add7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"3f38a3f8629c26f5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"eab612e4acfbaad4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"c9f24c0dcfc2ce1c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"0b305ec62075bf0b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"609bf7f8f112ba1e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"e2e97826d23f62d9\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"2d724de8c28d11f2\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6647552aecec6c90\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"00162ae835770e45\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"cf3eb85081574ba7\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"974bc20ac83e0c56\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"5991c2cba34e953c\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"2a6012f1185c0c88\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"fd8e26a4ed2d71e1\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"c6bf61193eec19b2\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"8318d866bd10e761\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"e9e0eb9118624d2f\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"555067d5ec96d60b\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"d45b0f3c6f03d3ab\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"3fbb770d6cdd41f1\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"30c65fa0117357b6\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"1c1e340c2f6b78cc\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"da65bd1130a41fca\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"5a15d4b73ab7cf14\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"a85b8dbec6cd1e7e\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"8d1ee99e5dc0e38b\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"8cb731cc24e93471\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"2b852129fe8810e0\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"a59d0935a91563aa\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"33075e97c2b948d1\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"3ccc3978afef5c53\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"5a9502f690122928\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"658e61dcd5c32dea\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"2856fb71454fc8de\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"4f573a8a35e9db4e\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"325773a3937410b3\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"804bfee80da3ec59\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"81a5062015e08c94\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"2d5ec0bc85393144\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"0cb4eaf21cd78bbc\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"33b8a7e1efb2bbe3\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"fb9d13c27a127480\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"ce893081b1c71cc8\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"63f4806567ef7be7\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"5beb479e059d4dca\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"f8bfd8bbf95cfa7f\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"388f57d6d73b2ec5\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"49d53ff46029eafd\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"1c0d1c5a8021e37b\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"63be58549ed33855\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"80e3433ec8504fff\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"77331926ece5ea6a\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"b86638fb236fc3bd\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"64357e15fc781474\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"6a05cc78287440be\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"ebf68eb9350706e0\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"fe5aa1db6c3670eb\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"ea22fd608856db9f\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"9eea0ef15558363c\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"6ebdc747719045e4\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"f9be67196eb8e451\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"403f30deea73d603\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"e225ef71597b394b\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"8bc39dc8f4344796\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"9301da7605560d2f\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"ad30d17d04170cad\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"569b71f23d4ae557\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"2e863d2e197f71c1\",\"/knowledge-medium/src/plugins/recents/index.js\":\"3da41f3e0f8b51f5\",\"/knowledge-medium/src/plugins/recents/target.js\":\"f7bf88f974795482\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"efea4c507e88e12b\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"4d97f24dfea728e0\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"c361d2610dfc645d\",\"/knowledge-medium/src/plugins/references/index.js\":\"cebfb617d999c907\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"52018a4d42777642\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"d4fee9bbf0917b05\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"0f619a6a08d26622\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"2c14f9d438dd0ea5\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"fc50390eb112dbcf\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"0a64b3508ba63959\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"3e41e1562ed16ea8\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"072c45d592020897\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"917c9db943b4a1a0\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"319bddb429015c08\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"d33cdd66fd4c0c8b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d288c2a8f652caae\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"504ea6ea66eb6b71\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"0837ad88d2eafed4\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"ba66149b4e103bb7\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"b53ff62ec67f2d3d\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"5ca0614bccf5e9d7\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"3b05585d87141ef5\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"7520d94941377dbc\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"c598649994b777bc\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"84979f58f0af027e\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"53c7883e0b01188d\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"5e0e7331971f58ce\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"e27cbc9624d4321c\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"f0f586e0e7430880\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"41bfcf640cbd00aa\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"7ea2eca164cb1a2b\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"ae9360489f9c1cc6\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"950543944020ec79\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"8eab04d52416e021\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"ca4a3424f6a9bfa4\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"ac06dee7066af894\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"556a77a4c75abdae\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"146ae9e6a494b9a4\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"ba41fbd143995061\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"6df534834169b897\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"3e355219fc7ad1d7\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"9d60b1a4e8b7996d\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"661711e0b0be89e4\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"22dc186b211ed02a\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"a906d2fba5ec5080\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"7c6649509df34ed7\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"aef2a8f0d1750aa7\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"27a0a24b126f15ac\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"990a498dd89059c6\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"eecf18c4980328dd\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"e1c0420f94cc4f28\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"2856d8a7f171136a\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"9eea9b1324097123\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"dee5f0dd9b58099a\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"f6aa357d0b607d6a\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"c630304eb07c97ad\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"8312d7c555c6b507\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"86338d178d50ed1f\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"5116ce5318b052bb\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"916c3f914a690a80\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"c9c77193475ab391\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"8e1ca18df10b37a0\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"526a917284fd6a79\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"d41f4d3d642a329e\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"7b0f81ec9640ac68\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"292072a9bd2d05e8\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"d9943e3edeb0ea9d\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"1cdaaa7f0b11b577\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"8995161458618486\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"86f7f1794484306f\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"7d379d7344690207\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"87b98cfa781da0c4\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"5c42a9854f2d7ce8\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"e55ccb229c9b5e3c\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"73d34acfa52fee00\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"ff8be55522922aa1\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"ee353736fc187131\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"9c2f1bc157257156\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"04ce4660e885cec2\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"9dc6ff800d353464\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"b5183a7c0711c785\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"7e9daca84207aeb5\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"4c3dee833f57ed34\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"c058586787628c81\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"62bb3e2c77c9e2ed\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"7dbdd9f92c18cace\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"34378d65324bd075\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"f0626efbca1881b3\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"a7e2b5c39d1905c3\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"38a3a3db54d0a857\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"84ed10f586704c15\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"fbfb112fc6032eba\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"cfc86cd36b470eb6\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"043aeb18be99fc0e\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"dcfda344cb5a8e47\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"b224538814c4b8b7\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"84ee78af5a8c6e82\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"66255518874f661b\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"7283558ab1d9b4a0\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"33194fc057831243\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"7c92fb8ce42d17b3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"2eaee0a8ec826b00\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"48c8f8c3176b3d9b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"c3dc466ca1e2c363\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"d931ddfa01af1ad3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"01954f46a65de12b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"3089f6c9747a6974\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"ed8527d3870f5069\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"e0dbd764b3f5c82f\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"adbbb94a85994b2d\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"c1ef94f4bc84e5bd\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"a1a8dca6e4989a18\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"40d56475a12852ce\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"5632ccf3262b40f0\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"cfcf82959a47f39c\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"cf8c290f1c391a96\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"9867775db7328080\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"56c4cb5277406382\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"0d254e02f02dbdf4\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"b8b2209ad7031faf\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"2e4403ce1fc81223\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"b89e6d726b540956\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"f81023271c894b24\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"8dcdf40794a1dec4\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"f202a01b79f14841\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"7c4df89c2aa7eba6\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"89cf6a4330d7463f\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"ee7732eb7e6c76c9\",\"/knowledge-medium/src/plugins/tables/index.js\":\"697a36127300bf95\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"948dfe8b40c2e392\",\"/knowledge-medium/src/plugins/tables/model.js\":\"1ab8aacf0be138ae\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"9ada092671766749\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"74303bb33e9690ec\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"0682a63bcfd66437\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"bf44db3d65ec4997\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"2ce203d0e283c1cc\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"cb3e1d26c4615cef\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"cbc09dbcc4f395f8\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"d47125ffd40a0c23\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"2b39f94c06592bca\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"660b1bb928f87f1b\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"f5e84305eab49339\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"6126b2408a5b299d\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"ebbadec12aa3f999\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"3f28669ae31e63ca\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"5c90918e2ef93bc3\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"44cd964b767c72ec\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"76a89d233c0d82b0\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"c7b9dc9a742efe93\",\"/knowledge-medium/src/plugins/todo/index.js\":\"38549c1769619ae8\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"4b99fb07ed355a50\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"ae68e7c8cdf444dd\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"1b3afddb5e04f437\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"17b47f11c2a6fc40\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"9f2cb8c185cb5eb7\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"bb8c0bf0bf700829\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"9f8e13638a0c1f8a\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"f0d99516136ad7bf\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"5548b534d8dbaa2d\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"0732ca9490ea7b7c\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"f27bb1d46f06f97f\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"f2f5a9f8518ed9f3\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"f9b6b2933b9cc0d6\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"434c64df0f708d1d\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"db484c38e740e58c\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"9113a3ecfbc9bd07\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"11fa288f88961eca\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"1ed1849d8108fe7e\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"193a102708e4e7e2\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"7b457741f89b0269\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"4ca36621234ccbd0\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"b6bb81a0c78d05cd\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"0fac22f991fb5d4e\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"b5b23d95509db3ad\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"d087ccf5e0b36220\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"a4427cb2b33ba23d\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"cc14d6304a704f1d\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"6cc834b28494d91a\",\"/knowledge-medium/src/registerServiceWorker.js\":\"cccfe2e5259202a3\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"c22f48b8e681a895\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"9c1ad55069f580e0\",\"/knowledge-medium/src/services/authStorage.js\":\"3a02e5240c1e0dda\",\"/knowledge-medium/src/services/powersync.js\":\"c018fedca0f89260\",\"/knowledge-medium/src/services/supabase.js\":\"d55d205f3f3ed3ac\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"0a5d0eed90fe440a\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"3ec1050b53a6b997\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"7ba7fa89b90d1275\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"4892e0e000bfde28\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"d677e2856b991560\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"d2a753a3e7d5e108\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"cac6ddbcb57c7e75\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"55afba0a2c7de141\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"1c312b9495afd699\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"365ddc2d5424d8c5\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"2fc4404c3d44e66e\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"763aa3da3a938a4a\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"d84258d1fb7e9c3f\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"fbe9100208610470\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"193f9a17f3f1076e\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"d5571929198b077b\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"aa54ad3f2892478e\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"e6e1bdeeaa4c3857\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"b41c5227d5c458cb\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"6c8107b8ca267865\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"33bd86714f3a39da\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"29888882904d295b\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"1ed31b54c457aded\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"a686ed111bf85ced\",\"/knowledge-medium/src/shortcuts/types.js\":\"cd7c388aca4bafaf\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"a32b0f9778a38940\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"6b94079ad89a337f\",\"/knowledge-medium/src/shortcuts/utils.js\":\"d4e6c43ab3c6f9c1\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"23d66381277b7599\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"4bf022e408b6fce9\",\"/knowledge-medium/src/sync/byteTransform.js\":\"8ba31de81f2e88be\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"26c9f40830b34142\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"b4e87c143452327f\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"d9681238512602a1\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"e7b6e824b69205f2\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"0127fdf200fc480f\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"32d48abfc17aa0d9\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"f3cc57b830d26aa8\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"6baa941e88bbc41e\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"73c0fdf4cb90cfe7\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"4e782f571e4c5f6a\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"c5174b0a0c0e007a\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"682f6f3ca3b6a572\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"83188eec43efcf95\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"27438ef320a6a227\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"4e11c1f3b3d5a9ec\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"cae6f95b32805fa8\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"8281955c82ea3100\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"5ddb733fce577004\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"a6eaaeb5fb6d4cbb\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"13727ff706865335\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"e1287139a32f543f\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"0c30975e4b08c169\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"5470bf2b52ebe56d\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"eb1147f6233cc145\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"30854216510a7010\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"09753b85fea72fc1\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"ffd390bab96767b1\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"4bd5935c798e6547\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"79cd771f330efcc8\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"81b891f75267acba\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"05e9fd7e1713e4c4\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"a1a49ccee94e8f03\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"5a31e092eb414c31\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"3da6dad245f33de3\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"bf30bb5c4968963b\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"2542407fc29794fe\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"d30caa283ae67719\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"5321c8d39959f4d0\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"da59fd554399361a\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"3a4265bbb554b311\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"822e91cad9cac692\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"9304e44345706b4f\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"be55370af4fbeb4e\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"aba43e5629e8b130\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"eb269addc09faa5c\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"4ddc3225b4ac22f8\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"036bb292e36d5c36\",\"/knowledge-medium/src/sync/transform.js\":\"a1e398539916d80b\",\"/knowledge-medium/src/themeBootDefaults.js\":\"542201ad3dca7605\",\"/knowledge-medium/src/types.js\":\"dcde3269bd1af021\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"0c26ba76199115d8\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"a3809e30c5f1054d\",\"/knowledge-medium/src/utils/array.js\":\"bf4b2077fdf16bab\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"d28a8b3a2ca5199c\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"d829f7b82b86e126\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"9e3afa4e3e01926a\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"ee7adfd1d9f48c5c\",\"/knowledge-medium/src/utils/callbackSet.js\":\"2027d7ee3586250e\",\"/knowledge-medium/src/utils/clientId.js\":\"5825c71827288207\",\"/knowledge-medium/src/utils/codemirror.js\":\"33325bf3b6303385\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"80ccad87306bec71\",\"/knowledge-medium/src/utils/copy.js\":\"73f50007467d8327\",\"/knowledge-medium/src/utils/crc32.js\":\"eb898b3dc5351c35\",\"/knowledge-medium/src/utils/dailyPage.js\":\"2c078b16e5dd4d18\",\"/knowledge-medium/src/utils/dbForensics.js\":\"b7f8fc4cb8ad6c79\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"3bc8c5792f3f654d\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"25834c744ee1b369\",\"/knowledge-medium/src/utils/dialogs.js\":\"a13453d64ff07b1a\",\"/knowledge-medium/src/utils/dom.js\":\"2f0c4008ccf7ca81\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"71f75892a93573f9\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"cd976619aae8a9bf\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"09423825a190371d\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"cf54c039ef0b4c83\",\"/knowledge-medium/src/utils/flipSlide.js\":\"5156d00bc4bba872\",\"/knowledge-medium/src/utils/fnv1a.js\":\"a71e0de0bbeebe96\",\"/knowledge-medium/src/utils/formatBytes.js\":\"a6cc07429156e1a3\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"2508e344c6fc8199\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"0ea91a98fe586a75\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"e8c35c397d588d47\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"0a75b955fa0209ec\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"4878a6fc7193c126\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"e30abe4506fd2175\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"d7317e1449c0adcb\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"4b307f6c58d5f004\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"e0127f4c7b5c6893\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"f0034f077cd497dd\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"fb7a4fd9f72a8b33\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"38d8439767834dac\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"2177fa01ca41fbe6\",\"/knowledge-medium/src/utils/markdownParser.js\":\"d59080c1489bcf7d\",\"/knowledge-medium/src/utils/memoize.js\":\"d2e63c6d038a4b91\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"86b9331135fd11f7\",\"/knowledge-medium/src/utils/nameList.js\":\"024c3ea907a410cf\",\"/knowledge-medium/src/utils/navigation.js\":\"51d0db983e73e72e\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"ab7099251cc203cb\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"46d39130af933455\",\"/knowledge-medium/src/utils/panelClearance.js\":\"e452bc27eee19301\",\"/knowledge-medium/src/utils/panelHistory.js\":\"61addcbf30489490\",\"/knowledge-medium/src/utils/panelLanes.js\":\"6c8fd80789215517\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"af18e298135e5940\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"71cabb580c58b96d\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"5bbd1b4dbc3f4472\",\"/knowledge-medium/src/utils/platform.js\":\"352c0b3fcaf72a28\",\"/knowledge-medium/src/utils/pluralize.js\":\"1dbee3706df32a25\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"ab967d1537029ced\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"c910ec37f9450b15\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"60ba5777c0afe277\",\"/knowledge-medium/src/utils/react.js\":\"e3d84b18f6ef1996\",\"/knowledge-medium/src/utils/relativeDate.js\":\"b14048ca489fc8b6\",\"/knowledge-medium/src/utils/relativeTime.js\":\"24a01766196e6015\",\"/knowledge-medium/src/utils/renderScope.js\":\"e01739a17b81eb69\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"e21ab932d29d843c\",\"/knowledge-medium/src/utils/routing.js\":\"bc3c3b8063891438\",\"/knowledge-medium/src/utils/safeMode.js\":\"00f800f6cbd1d69c\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"606dba729981a6b8\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"62d6fc844eb96798\",\"/knowledge-medium/src/utils/selection.js\":\"38355beaa47f7120\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"c5dac8557a189609\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"e9229ee22656381e\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"4e93ce7a390e6f9e\",\"/knowledge-medium/src/utils/state.js\":\"19481ae2bba6c3ed\",\"/knowledge-medium/src/utils/string.js\":\"1d1e168e347a22d8\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"5d507345b7a4b915\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"6b5aae09552777aa\",\"/knowledge-medium/src/utils/toast.js\":\"8d127ef94fbb4cab\",\"/knowledge-medium/src/utils/toggleStore.js\":\"c9e36843a434c162\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"7c81cf97ca75c8d1\",\"/knowledge-medium/src/utils/userActivity.js\":\"3006974699af707e\",\"/knowledge-medium/src/utils/viewTransition.js\":\"f599746993c037ad\",\"/knowledge-medium/src/utils/viewport.js\":\"90a81071150cb0b8\",\"/knowledge-medium/src/utils/webLock.js\":\"38e02a8275b217c6\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"ca82a338e0f71059\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"d8dfe1a2ea55eaaa\",\"/knowledge-medium/src/utils/zipArchive.js\":\"18e6f7de3441ffb6\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"007f371ad53f9655\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"051f647545a30f69\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"e59ad520584dc5a6\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"aa6a69e1cf2dbd42\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"f2798b51e71cbba3\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"e08d039d6205cb34\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"8257d0ff5a0dab7c\",\"/knowledge-medium/src/vendor/react-dom.js\":\"0f6894fc8fa4104b\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"288a939930942f5f\",\"/knowledge-medium/src/vendor/react.js\":\"3acbfb37b3d7f4d2\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

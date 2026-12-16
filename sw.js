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
		buildId: "070c83a334a3-f32e4003",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"93420bc102ef3432\",\"/knowledge-medium/index.html\":\"93420bc102ef3432\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-Cbryvx2t.js\":\"690c78b61ed88817\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"eab4341e821758c7\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-B_dW5pi-.js\":\"40be0d1dfb25ef5f\",\"/knowledge-medium/chunks/FacadeVFS-BALV1-E7.js\":\"63ff31943be79da4\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Bs-lxuMO.js\":\"6ca1e0a24d00bbe2\",\"/knowledge-medium/chunks/MemoryVFS-Dj-fLNs3.js\":\"070d30dc921560da\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BXfc3LR4.js\":\"132939e8ff962ada\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BEQzKKAA.js\":\"cb136c91b2118b89\",\"/knowledge-medium/chunks/Preview-DbbXj-zO.js\":\"bc6b12dfc3b637af\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-6-V9NecP.js\":\"26f6f11315540b9f\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-6HCUquBG.js\":\"211c6a550070c826\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-Dsn4cz1E.js\":\"7bf21be376f935b6\",\"/knowledge-medium/chunks/freezeExtensionImports-DOS3rJAj.js\":\"e552b76fd3e1c240\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BOB8qA-n.js\":\"58d6fbc1e52a831a\",\"/knowledge-medium/chunks/react-BpfX1H4H.js\":\"6672802064425250\",\"/knowledge-medium/chunks/react-CW2dgg49.js\":\"36830a1ad9a5a470\",\"/knowledge-medium/chunks/react-CuuaKjoX.js\":\"78e707ba1043cd54\",\"/knowledge-medium/chunks/react-DrfHFqUR.js\":\"5dfd66d72488c9b9\",\"/knowledge-medium/chunks/react-TFzY7jHs.js\":\"50a9a7f8411e3173\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-Uo52JiUB.js\":\"1eaaf2182b8d5ac0\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Ces1lVvE.js\":\"7f991a9352cbc063\",\"/knowledge-medium/chunks/react-dom-server.edge.production-MXJYxiob.js\":\"75ea4c74b0616472\",\"/knowledge-medium/chunks/react-i5mjXaHx.js\":\"ed3f214c884d5185\",\"/knowledge-medium/chunks/react-uMBIifxG.js\":\"fa264b0fb61e153b\",\"/knowledge-medium/chunks/server.browser-6gdoLcQz.js\":\"0684fd199f84f850\",\"/knowledge-medium/chunks/textarea-qM_QYJWj.js\":\"610e8eee2b6b6ee7\",\"/knowledge-medium/chunks/ui-CO27VO5e.js\":\"2643df69942d4462\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"f8440a0c914581a4\",\"/knowledge-medium/src/appUpdate.js\":\"fd5d0820602eb15b\",\"/knowledge-medium/src/appVersion.js\":\"4b50e05fc78252d1\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"3fbcb03205c9bfed\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"33a620b489fa8522\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"c50d99e1d6cd1ec6\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"39986439c87e7b61\",\"/knowledge-medium/src/components/BlockComponent.js\":\"60d27bc8d346d1ab\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"e1a12ac3268ded99\",\"/knowledge-medium/src/components/BlockEditor.js\":\"d6518404d2930cd0\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"18a821bc56a98502\",\"/knowledge-medium/src/components/BlockProperties.js\":\"7558285436bf2969\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"223c55483fd50242\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"4773e20bfa6fd541\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"e044c8f546071ff0\",\"/knowledge-medium/src/components/DividerHandle.js\":\"7e435563eed9e44d\",\"/knowledge-medium/src/components/DraftEditor.js\":\"2cde4c378f5b23ae\",\"/knowledge-medium/src/components/GutterPill.js\":\"f558f5b86427e4cf\",\"/knowledge-medium/src/components/Header.js\":\"52b1f227d94f46b0\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"844ed8685c1f6eed\",\"/knowledge-medium/src/components/Login.js\":\"5aed853d18a61504\",\"/knowledge-medium/src/components/SourceReview.js\":\"e842be85c40e202f\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"61104df39c9e8ca2\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"b3774b218580488b\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"069ae120fe375343\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"cc9775859a4eb156\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"821836beca4b7abe\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"82daf0b2443375b9\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"e466a2d003b05a29\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"bd1644a052fcde0a\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"934b89dd5afed80f\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"0709a3363c7db070\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"270a831016d1aea8\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"9cd362ebb340d800\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"94693ccc8de2d022\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"77ee908f27cfa0c9\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"787e2320c6b6f670\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"3257839405ce5132\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"65698171d734785b\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"c0aa176ae0216d5e\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"499bc16abc7281f7\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"cb2646b08eff5e1f\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"52145d96d84a2c85\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"5e41b9fe6e2e2c5a\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"6847b0fe49e0237e\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"9cf4157a28a93977\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"ff338e7d88fc7f9f\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"22a6b90897f00cf0\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"afedebb186698aa1\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"b0520050ec5caa64\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"0f2487c39f894051\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"3e996ebb7639dc3c\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"49110129a717def4\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"a5e7ea072ca0fc67\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"7d24665e70ddb1ff\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"6eb2ae9c77329aea\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"d833784ab8d898ee\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"759962ed3803da6e\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"c67809fe2552d5eb\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"b4430ef2153103b7\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"4f488e42f0d30d11\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"c0a04b1aadc900a8\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"58ffa25977981f35\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"9e3eb1b7af34c590\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"0a589f3995250e65\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"dbb4a69f59aee5cd\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"4e9e9fb09c3d9a2c\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"a088891f552efbb3\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"2f9536041edebe58\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"d8d210e3099dfe0b\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"e4da9fb18c5103da\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"a78d2c6105f5077e\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"f3265e1204802574\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"e726ab3de38e74af\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"8c7c88524d94a900\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"adbbbcc681f76ed7\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"b6239290564f33f9\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"a0d6ff0d8275b4e4\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"ca9c6a81765ae890\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"837ec2743007bb7d\",\"/knowledge-medium/src/components/ui/button.js\":\"1351ff3f86a3d73f\",\"/knowledge-medium/src/components/ui/card.js\":\"2fd8cdacb50cdaa6\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"fa6cb838189356a0\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"ecb8074ce0ccaf27\",\"/knowledge-medium/src/components/ui/command.js\":\"9cd354d57a0273c3\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"8b668eb931a65706\",\"/knowledge-medium/src/components/ui/dialog.js\":\"fdb1e0f0ae360e3d\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"e006382eb82d1d54\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"580a69c7c9e83b17\",\"/knowledge-medium/src/components/ui/index.js\":\"da6b50e05bf7d950\",\"/knowledge-medium/src/components/ui/input.js\":\"bb27599ae20d19a4\",\"/knowledge-medium/src/components/ui/kbd.js\":\"0ca88293b24e8911\",\"/knowledge-medium/src/components/ui/label.js\":\"25a487bc7185031c\",\"/knowledge-medium/src/components/ui/textarea.js\":\"a421c152182a9849\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"2b81ce9336186743\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"f2d83df0a14598ec\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"ccbd775a5039d3f1\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"f549a304d2d2b1e9\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"6b414ce186f85861\",\"/knowledge-medium/src/components/util/error.js\":\"0c7e6a477d665539\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"2092c1a47a258a88\",\"/knowledge-medium/src/components/util/suspense.js\":\"c343e55207308a6d\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"b469f525741b367f\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"716e0affa99ddcb8\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"f0f06449d0a80f3e\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"e666840e3ab39469\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"12beb97ae6ce14d0\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"d2a8394fc6bc23c5\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"4808a79f7832e80a\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"5da93ca87528108c\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"2deb9fb54779aff6\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"b66e4774095e6f4b\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"773f2f6ab801b679\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"efc19a6702c87fa8\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"d241a5aa88b9c2ea\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"db405cd2e3f64efe\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"30753f9195f64ce3\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"38a7df0f9e54c784\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"1c1a6488881fec44\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"8313b5d5a5beb5f9\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"d93e4739bf19a976\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"a743f297702c3b2f\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"2ce792e41f9b76b8\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"d169d106df55ae1e\",\"/knowledge-medium/src/context/block.js\":\"67fd9d35c973db70\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"900e4c1514bda87f\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"c36e214a1195059a\",\"/knowledge-medium/src/context/repo.js\":\"cb2e29551909ec32\",\"/knowledge-medium/src/data/aliasClaim.js\":\"aac28a3155cd1860\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"b6bf801bcf400753\",\"/knowledge-medium/src/data/api/blockData.js\":\"bdfb54efc41480d7\",\"/knowledge-medium/src/data/api/blockType.js\":\"760ae3d52780f247\",\"/knowledge-medium/src/data/api/changeScope.js\":\"e7857999c920c2c8\",\"/knowledge-medium/src/data/api/codecs.js\":\"96867c650651db3a\",\"/knowledge-medium/src/data/api/derivedData.js\":\"45f901d1c4c3b917\",\"/knowledge-medium/src/data/api/errors.js\":\"4d2069e346f348aa\",\"/knowledge-medium/src/data/api/events.js\":\"d02ea309061d7390\",\"/knowledge-medium/src/data/api/handle.js\":\"17501bc0790db100\",\"/knowledge-medium/src/data/api/index.js\":\"64fc74aa8a762f82\",\"/knowledge-medium/src/data/api/mutator.js\":\"bead2302220f06ab\",\"/knowledge-medium/src/data/api/processor.js\":\"92c489abeccca73c\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"055a6654600a8f3c\",\"/knowledge-medium/src/data/api/query.js\":\"9c214347f671c3d6\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"81cd2356c114fbce\",\"/knowledge-medium/src/data/api/schema.js\":\"17501bc0790db100\",\"/knowledge-medium/src/data/api/tx.js\":\"17501bc0790db100\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"0c7315fabd9b03fd\",\"/knowledge-medium/src/data/api/user.js\":\"5ce2ccbf2aca198b\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"3a53d76627caec1c\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"1ff9804687016bb8\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"fe9e082b0cdc34e2\",\"/knowledge-medium/src/data/block.js\":\"e299272e0f31efd5\",\"/knowledge-medium/src/data/blockCache.js\":\"9ddadcd65f93ff05\",\"/knowledge-medium/src/data/blockId.js\":\"0fd0e140505582d2\",\"/knowledge-medium/src/data/blockLiveness.js\":\"d1cf72e36e4b51be\",\"/knowledge-medium/src/data/blockMerge.js\":\"f40ce3a700d8177f\",\"/knowledge-medium/src/data/blockSchema.js\":\"2f5ce5c9a0a2959c\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"1bbdab601671701e\",\"/knowledge-medium/src/data/blockTypes.js\":\"20bf5cf3c5f125be\",\"/knowledge-medium/src/data/childrenView.js\":\"97bd2de48361364b\",\"/knowledge-medium/src/data/clientContext.js\":\"c1a013bcdf15ae95\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"a1fe90031b467244\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"9e0ae28c59e8ece1\",\"/knowledge-medium/src/data/derivedIds.js\":\"93d090fd60128aa2\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"d11b3c7d6b28beed\",\"/knowledge-medium/src/data/facetBridge.js\":\"b39bdb2b3d18d83f\",\"/knowledge-medium/src/data/facets.js\":\"fa227dde8566f11b\",\"/knowledge-medium/src/data/globalState.js\":\"daf25ee4517d2ec5\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"af257a1dff09b46e\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"2baa10290ed8aafc\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"e57047361345a44e\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"b820f193caa5e503\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"fe0f0508de486be5\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"c947d93c3af93106\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"4a3aa1fac32c02ac\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"5359db703ff4a976\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"cdf27013fdc760b9\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"09225bdeebf8f82a\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"de339f151be21085\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"66cb0860b8d25ee6\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"94fa2f71f2c03c07\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"07ab14f59b37749e\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"52487fd31d3c1e09\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"374e6a47934f6f58\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"a81a7df7ae12c5be\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"bd0c01b2ac421cf6\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"f77b53c029e301ef\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"9b0d42e47660f325\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"8e579238f33f5bd0\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"e44f28a474e5a64e\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"08774daa010ecb5a\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"a4ade3dfa2b14c2e\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"5b45960ba611a9ac\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"10263ea4937f9f09\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"bc9db02658a96a14\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"2d4f4b7ade852b43\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"58ba5a40568c80fa\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"3f94fcaf260267c1\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"bb8ef738023b076c\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"480420c3456d666a\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"7546a76ee8094a1e\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"7da84f7920a26884\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"e12ea725e8ffb6d4\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"2c95752d7bb1d4b0\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"5c9eb99bda6c2f00\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"4d78f98957cd5cbf\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"168947c01d2ed280\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"26f5ed958a5713e4\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"a0183b390de47ddd\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"1d2a989cf087564c\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"a8975ac1a1e50a1e\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"2dcd919b0ead8743\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"782e3cdbd276d5dc\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"ee6eed0aba757ece\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"57d97843f05351c3\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"4880cff0f6c09ae7\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"1fc90011448bc314\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"7b1be18b4eeeef68\",\"/knowledge-medium/src/data/invalidation.js\":\"9b3ba3efda588b51\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"5f637503927b13ab\",\"/knowledge-medium/src/data/kernelPage.js\":\"448f2508bb562e63\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"beb1ba8ff546658d\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"4a7c734bc555296a\",\"/knowledge-medium/src/data/localDbStorage.js\":\"e9ccb28cb002334e\",\"/knowledge-medium/src/data/localDbVfs.js\":\"e02c89bb1aaf1882\",\"/knowledge-medium/src/data/localSchema.js\":\"9cb43626d12ddc13\",\"/knowledge-medium/src/data/maintenance.js\":\"7d282db1f3361a03\",\"/knowledge-medium/src/data/mergeProperties.js\":\"5cd743f89e9999d4\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"d8c91b3071e269fe\",\"/knowledge-medium/src/data/migrationsPage.js\":\"345b96df936a7db5\",\"/knowledge-medium/src/data/mutators.js\":\"39dbe1f78e3cfdb0\",\"/knowledge-medium/src/data/orderKey.js\":\"c97306b70dcd3c57\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"6f48bc3fcdd95204\",\"/knowledge-medium/src/data/outlineSurface.js\":\"5593cfeafede4903\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"1a788209ec26d21e\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"cdde286aa84bd81d\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"7ff2756126dca972\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"078b4ef21e1c1091\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"a2e41eac45919573\",\"/knowledge-medium/src/data/properties.js\":\"b7c4693de9609cda\",\"/knowledge-medium/src/data/propertiesPage.js\":\"07cf5eb886b20874\",\"/knowledge-medium/src/data/propertyChildren.js\":\"b08334f0e482bf64\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"f2b794da48818c6d\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"8d5429d149464472\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"2a1058da458bb0c7\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"87a8457851169e8d\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"c75fc1ca54d4c30c\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"30d7e2dcb92e6217\",\"/knowledge-medium/src/data/propertySeeds.js\":\"8012c985fc4037a7\",\"/knowledge-medium/src/data/recentsPage.js\":\"9d7ba7c1531b5475\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"0b038644bd218cbb\",\"/knowledge-medium/src/data/referenceBlock.js\":\"a995290dc5bbdb30\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"f08a724ba86e3cd2\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"62d308bcd731c9ec\",\"/knowledge-medium/src/data/repo.js\":\"0d1302d70261cf5a\",\"/knowledge-medium/src/data/repoProvider.js\":\"6827bd9d1e387f1f\",\"/knowledge-medium/src/data/rowProperty.js\":\"c1da9f08f7661844\",\"/knowledge-medium/src/data/searchFilter.js\":\"89d1d59ac7e8b0b9\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"7b2b3b68bcc0c3ca\",\"/knowledge-medium/src/data/stateBlocks.js\":\"bd44b115e56a65cd\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"07ff96e0de6a83d7\",\"/knowledge-medium/src/data/structuralInsert.js\":\"c47d43ad3b1ad91b\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"0fce752f34b9d8a3\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"a3471aee6c097ce2\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"d0362a50a0d7726e\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"68ad48da7a47e552\",\"/knowledge-medium/src/data/targets.js\":\"f8693dd9d36ec2c2\",\"/knowledge-medium/src/data/typeColors.js\":\"822a965bf5fcfbe5\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"48d4de94d3349480\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"84161627cf4ab3dd\",\"/knowledge-medium/src/data/typeExtraction.js\":\"5b5cfc7335be6a78\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"6c33ea6f834f40a4\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"a4097741f478db97\",\"/knowledge-medium/src/data/typeSeeds.js\":\"bddc4e753075f74d\",\"/knowledge-medium/src/data/typeTagger.js\":\"58a92eaf49979c2a\",\"/knowledge-medium/src/data/typedRecords.js\":\"e31028318c759e62\",\"/knowledge-medium/src/data/typesPage.js\":\"af0bb27b46d9dbbd\",\"/knowledge-medium/src/data/userPrefs.js\":\"a349594391242dbe\",\"/knowledge-medium/src/data/userSchemasService.js\":\"4a9662b2b7db69bf\",\"/knowledge-medium/src/data/userTypesService.js\":\"c36d01a955479a7a\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"6544e5e617ccc8ad\",\"/knowledge-medium/src/data/visibleChildren.js\":\"a316715807446a41\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"61039054d5969fe1\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"d6ec78345c182552\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"c5eb85322e667b52\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"4cd93f54c8fe8a51\",\"/knowledge-medium/src/data/workspaces.js\":\"ba17ddd55b64d3f1\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"72bcbb1777221620\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"5a77ad2867990f70\",\"/knowledge-medium/src/editor/atTrigger.js\":\"f039243c17feef3a\",\"/knowledge-medium/src/editor/autocomplete.js\":\"44a8dd73ee1a3ae4\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"69f452b851190993\",\"/knowledge-medium/src/editor/contentFlush.js\":\"a0433aff082c6142\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"246075542c15f8b9\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"6d5943228adde5ae\",\"/knowledge-medium/src/editor/insertImage.js\":\"8756496adb6b32c1\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"3f12b8a177c19829\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"a2803ae2447d59b1\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"41a9d2d6c42535e7\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"da16a1861c7c3178\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"a57a3c5fe60597c8\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"122a0bad8a8f6d80\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"8f6eb4300255ff58\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"e41747daaaa3b200\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"e06d5609eddcb9c3\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"02c3e861c748830c\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"82bb2a44551d6b14\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"61e1acbf3429e44f\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"cdac43a5a50e892c\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"57c73764e661cc1b\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"69a4c1f04462b543\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"5c50c69ea585d40a\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"a100269b730911de\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"137fb3ea7c12aaa5\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"47ed19b2c6e690f2\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"233912c7d964b872\",\"/knowledge-medium/src/extensions/core.js\":\"25e80e77b71bf216\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"8468a341697bd71b\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"edec7ba1817d2da8\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"0191c203c2602c78\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"729b9465c11534ad\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"84f45a919896059c\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"8d0c9eea461e4bdc\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"d8d560d79f58c9ca\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"d7eb409474d5a802\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"29aac3a098b0c04c\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"a42ccfa43bfd25b9\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"f4555e6f56f2e833\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"d218e225ede38dd1\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"a2ec18b550c5f6a1\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"866ecb10a12dc271\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"bf4638495e53527f\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"2169ea4ac061d0f2\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"5adbbe76ac753526\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"b81f046b4f947f04\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"cd21598618a91b8c\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"e745f02bde5eeb81\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"269f22f7d6ecfb34\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"e4388499781eae49\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"616093a12cce15b1\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"51cf02295044e851\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"98a530564d402696\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"048aad40084a3f56\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"079e180060742ee5\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"333a2e78f79f3e19\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"01052f92c45382e8\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"64c2d4b686e36ede\",\"/knowledge-medium/src/facets/facet.js\":\"55d6cadb93750970\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"6e3152fdff498f9e\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"352c58045a074bb0\",\"/knowledge-medium/src/facets/togglable.js\":\"34cf722360487521\",\"/knowledge-medium/src/facets/variantFacet.js\":\"d71ad5940c6bdbe3\",\"/knowledge-medium/src/facets/verbFacet.js\":\"6484c879befd9f40\",\"/knowledge-medium/src/hooks/block.js\":\"03a1e8d5f9c0f86a\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"824cc15994d9bdc4\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"6e6ead143293ce9a\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"70f385c0d55e4724\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"44857ea429bc4b29\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"de599a02608a7c67\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"7c59ac77e3783650\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"8b60f1b72355c78a\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"2bf544fd4beb3ae0\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"33d9d298444da631\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"c386e10bb9a7f66a\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"ce946e5a79aaefa3\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"a864f9883b26388f\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"9f7941569cc8ffa8\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"746739da0e29c154\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"294265348d1a7cf4\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"b620368a8aeaa716\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"472410306eb74583\",\"/knowledge-medium/src/lib/utils.js\":\"7d216c8b334dfcf6\",\"/knowledge-medium/src/main.js\":\"2c49019ade33bb13\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"2c660ffa8e002ec4\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"ef92e8e385aabc08\",\"/knowledge-medium/src/markdown/context.js\":\"d21354186dd78aca\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"fe0be70ab1d63fa1\",\"/knowledge-medium/src/markdown/extensions.js\":\"499df35c88ceec4d\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"1406991ba2b9350a\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"8c2eae676101d211\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"fe2876b2d001a245\",\"/knowledge-medium/src/minimal-editor.js\":\"eccd18e15cff3ed6\",\"/knowledge-medium/src/paste/armedCut.js\":\"e2f7fa2ca39a57e1\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"edb19fb87b657063\",\"/knowledge-medium/src/paste/clipboard.js\":\"7020feb9046f3cc0\",\"/knowledge-medium/src/paste/decision.js\":\"7a1f65cae153586e\",\"/knowledge-medium/src/paste/operations.js\":\"15cf374520a10279\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"f4f0ad2c34419182\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"201ba78222b22674\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"c9cc5f52fa59e5b1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"46040e43c3a8b72b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"715358959bdd2852\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"80d7cb46d9b37d22\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"61a88f3626eb09e1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"6517e484728b4b02\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"276c739bbb4c70c3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"b2dc6ffee682dac8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"d2cbc9e39f11f55b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"6fe979bc0c5b57ec\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8bbf509676aebd94\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"e58fc26395a92485\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"bd3e6fb0062b291c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"7a6945ff5d779a68\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"b8e7301f497a1bae\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"5a183b5dd4490ef6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"cbf9766072b224ec\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"ab358a6143ea1a28\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"33a2f56fed41fb01\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"178500cc1643a42c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"375a3f1a8032c86f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"dfbfe81db08a1131\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"0afde6ff3d275481\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"2fbc483dee2d437a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"922d6b296c950830\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"39d671a3c72ce82d\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"8ac76009784c6acb\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"1cd9e111330a17a9\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"d120c092713955ee\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"55d2ae556f49c840\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"4ec99ceeb33ee403\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"7c5f7b11bb33a767\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"770ebd337a0ada1b\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"61ff4f1d42430c4a\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"3e49c10c15e85fe4\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"1bbc2e546b73d835\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"16e906d9100b5d22\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"9183a54aa5567802\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"866e5404c10eb433\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"7cbb3f5724e70130\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"5703a72f5311d579\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"dfc4c4d2d2c8a0dd\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"332a36d3838b3c3f\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ef6716f4b483376f\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"c31a7a53816d837f\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"9b7fbe9df7ccd96c\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"d8ba61bcd4c9d36a\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"29f8882a17e60b67\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"eca9d8b207c36496\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"8d773956e18290be\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"65aa9488bf829980\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"b854838a069dd1b5\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"95186218db2a7cfc\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"0dcd15c08d6d4aa8\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"4fb1173585bc4105\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"2ab392900bd78225\",\"/knowledge-medium/src/plugins/alias/index.js\":\"72e1fb48eef7ac65\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"7f8c8cc9fb6d2491\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"e6650518c5ca68f7\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"be3507f084ececc4\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"720c67a3c88897d3\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"40fd2363d049389c\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"9b2e1049b0741f3c\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"1a9f105b75737ee1\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"776b10b1e8f536e5\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"814397ce157d5ebb\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"55d7fc1593af01c9\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"c96899c2021728da\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"d98adeb0b24f2b37\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"7dd84a69a22c1470\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"39284f0dc146b1e3\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"e03d7819adc145b9\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"4099800339691157\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"09a355d1d0e47005\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"4d7abcf02c6b580f\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"0fffd4575780a5e4\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"da86bfcd480b74d6\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"b2ae6ba0194a089b\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"e61fe340244b5bd1\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"1b68fe3a7299e6bc\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"c3d64098cc2018c2\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"38afef475b6e30ce\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"18004b6e07e7da71\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"b4e35db30ff6bc9d\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"758cc32e4851b871\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"dba18bcb90037a08\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"a9da5145bd24a720\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"b64e66b34b04ac98\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"2b39f96496619141\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"35da2c9ee4e678aa\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"ae6fcff1362b8867\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"e159e3c50a821e40\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"fa091847ca5a407d\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"7b80f2b31b77ec4c\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"bd54f4fdc3d4f4f2\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"fc5937f8029a49fe\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"c59c0d560f52f410\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"027fdbf53aa0b13d\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"311a4045d98bcd92\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"3373a58061fadfd8\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"dfef5c0c2e6fb34a\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"cfe610d3ce06ab64\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"51cf52d3c43dc0dc\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"fc5813b5b794376c\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"0b648279bde26150\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"98b40430d945a2d1\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"af41e7db41af368a\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"e03a6f27f5c5eb73\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"085f06621d9e6815\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"7f3aaf42b5a40a2d\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"91a140a152452e13\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"f0eedd347aea5add\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"4f7b922091a6e77c\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"a5f34f741c8889d2\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"bbb5dfa593a34c8c\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"b034b8868a98999d\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"4e1b4a1d84afbc80\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"fb0ec93eced57632\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"bf5711da5275466d\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"321162f82a93e4e8\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"25c87cad4a0672c9\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"57e95699b180cd42\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"48bd9ea8647d50c4\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"1bc7230ba46f70e7\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"5a487a8a2e9aa90f\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"e84b85341407acd9\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"3c019a26c830e452\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"1c503b80c7df011e\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"bcae76ccfdef7c0e\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"3db519a655653431\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"3078f3233b3be816\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"471817994ce628ed\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"5a3e842d5b038746\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"40a217ccad2b6a90\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"0dd2fd211be4b992\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"a4ab5f5c16c265ba\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"484479514501da6d\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"3ace0effa9ca4dab\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"f312e0836bc2a021\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"c31850683cf1ebed\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"5e83fa04d4cfb6aa\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"bf9ce8e8f31f0331\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"af6e433bd66c47ea\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"44876ef51899a70b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"33b047f4812726d2\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"85972b284f31e471\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"9282ddb272455677\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"69e0790255785d5d\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"35bfecb3f35277fe\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"8e3c1b6d573f6486\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"fe309db365df4436\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"1ed0f8b755c5eda7\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"14c664995dff4712\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"ef05d522571ce6e2\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"e8b7a7f5ccb988b4\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"e6f11821a7f4e68f\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"766aeb013b0335e0\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"5cbe4804fd50a4b9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"7d038580f0c84e82\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"0e3104e04fa2a126\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"9b80f8ee83d8fb80\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"2e809d31fd3f5685\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"4401a1bc27c6ade0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"6ae943e2e08c891f\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"76e22284c434e6a3\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"ad9054ac586139af\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"85d28b13fc518a83\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"b9a839e1cceeef64\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"d1e767abdbc32ac8\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"58fc3062b72c06d7\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"bdcbe113e1be749b\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"64b5424f3d640126\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"ab2c3786dfc312b9\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"337b1cbc50559b33\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"cd3debf9f2bd80fc\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"2584de844e593fd8\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"a7cfdb7736b07f3e\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"26cd6a4232ce7bcf\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"cb0053018dfd4752\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"0980962ffe312c06\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"f4d5fc0264595c42\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"550501e5d8b0bbab\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"bfa4b3a572098332\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"1ed10e592e17c9d5\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"5e3f1fde4466e0a0\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"8249a51dd9e6563c\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"918f7b943e933e98\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"4482a796f92d459c\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"8383e60a73b1706a\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"aae242ec202a5c91\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"9d9044a03f384b96\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"eba0ca3406478454\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"29160be0aa17cfa6\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"26dfc280d2fd972b\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"7bb61a4b8e92e2ea\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"dafaf1a2470ecab7\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"732aafca412998e0\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"dc4ea99790c6cac2\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"f95a36ff35f5aee8\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"2e6935ac568a9425\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"e2c9d1a89af2d63b\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"93b477430ce70133\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"e3cf703024a02cbf\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"c9173395a6b62052\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"b8172faa02451e8c\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"1467fbcfbf47aef7\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"4df8591e7806a932\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"6e5061374ec8e530\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"0e7cc30cabfddd06\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"08b1095c54c01854\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"46ec87239f5c17ee\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"16699fdb0617368c\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"c0049ea4b128cc61\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"9ee5960092cf2e1f\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"12a0555f4e161d20\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"6f93a6cd52ac957f\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"e7527e321b911adb\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"6f846f1287047bc1\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"922b1a0d75b720c0\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"c11b1524b32dbac4\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"dd97817921e5690e\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"35472409518ab6b9\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"5b2eef6664a3a983\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"ddee65ec5d59ecae\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"48bf43d4f621073d\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"9624ef294f3cdfd7\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"a849f110df125d48\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"97642f5b53a9bed5\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"72716ea90ffb4c96\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"60d5809a68fe7a6e\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"bf79908b5b8ea08d\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"5d133649113e8fc5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"a90ebdeb44131607\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"84cb0eae689945b3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"0bf795e8f2832991\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"aeda14eec4c16a7d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"b569b1989de83816\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"265c0c597f6337e0\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"2fbacddf07bc0a6f\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"f84b3cf280a00eb0\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"3e3a63e7be4c1fdb\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"6835bf1073afdbc0\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"5a34bc41c8b4661d\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"bda21ae55cf30ab8\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"20057cecf1d197e6\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"f7af3b46d3492e4e\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"cc585b3949c00329\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"e7e281a58fb3341b\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"491e2d7534ce4dfe\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"3fc6b6f5d1fda958\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"1c20dda19f7d200a\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"ea9d4f884088cc5a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"1c254beb82a65dad\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"f9be7e2f6a4c84fd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"c558e32b5342db6c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"6439738ff8506556\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"e6baed74e03f1771\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"727feaffd5908cbb\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"adb141f7e82dafab\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"0fecdead30bfcce6\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"2e1eacbbec9e66aa\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"252d14fba9808b0e\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"a08e122b0cd608af\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"385d66a421dc6cfc\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"19b89ba309303d91\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"166bb6d9e7b46ce5\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"bc2a5f0a48c31f21\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"ec52a635c4f7c8fd\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"a57c05f0e538317a\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"6ccf31324d129c66\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"166558f265f55df9\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"9c87f2b157cd2665\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"34e85382bbc13219\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"0114f4d2053a6099\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"3fe7d5346916cf0f\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"d0c8439f213592f9\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"320a747875d70e25\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b165e84ece622994\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"9e8e9623d961fbbf\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"7c5b4f0342c88a0c\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"b4fa9f997b2648b2\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"5df6e3fdc7513f46\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"ad2f2c5a9e2d81d5\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"fcb5fd177f5f2a4e\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"e2ba20aa9425dd4b\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"886ef7db9e3a7446\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"54c75798fbd33b47\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"36e2910fc0718288\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"bed962a9cce5e05d\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"3fc306a903eac6f1\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"f7d1c97d1d79d6ff\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"08bc52d523d6388f\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"fabf16a54f5bddb2\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"cdfa0c6e981d514f\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"17a1274668ef29ee\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"466654543dce6dc5\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"3a7197c64d56820f\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"a8e2414ffc146dfc\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"4a3188ca0b1a47c5\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"6adaebb165b3fa07\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"f0ceaf178c03999f\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"3e0168716dd56a8e\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"bde27c7313a8d736\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"26780a80b1d1254d\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"75cd46042744a1dc\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"c6bdc99b31ae4c1c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"e3788ab19a6aa478\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"36ae85d87a246592\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"89280175cf503e0a\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"68d949b7799537ad\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"e0910dd8b21896d5\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"185396896ef47932\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"4e6e23d0dc828ee4\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"e2d72ee8d9fde143\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"51f0b716cb636c19\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"705b27b31d9b72e8\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"805fcfa261c6bad2\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"551f108671cffa1c\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"bca78c2e4320cfe7\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"d2ddb111401b2baa\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"a98be5cb1ab6d1c0\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"0622e533da7f514a\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"854f2e57273bffc8\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"aaa784e3b7bd69e7\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"b6c5990fbb0222a1\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"bb6fd6b1bbeabb5f\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"7ef98938663827bf\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"6f1b1f77cf554900\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"b4baaab0d34e0686\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"23f095f6de00e66f\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"4648ad1b4f7eed52\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"726fb7f5150f0a40\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"1458cf4f50a4c0ec\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"5cc69a135f2d7234\",\"/knowledge-medium/src/plugins/geo/index.js\":\"0f946fa8e694715c\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"f85ccf26e31f68a2\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"58a105abbdb4e45d\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"f0c50fa860ef7105\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"9c7c98cdadb6e754\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"aa221c4752611011\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"37e67a1fba93b50d\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"ffe24bac56bf0541\",\"/knowledge-medium/src/plugins/geo/query.js\":\"2cb19aa5252a4e51\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"3eacfed649296c86\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"e81aa9001c4fcd03\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"5b823d1e00188f0f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"fc4c0fdf46299bbd\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"8c9a26db7593cd30\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"88383348d98e40b1\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"6af20b67d0d580bb\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"32aaf499537aff15\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"909547dc591be288\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"9feab09bdce3fede\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"516df2a72a7e3c3d\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"44117fb393d7f3b4\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b9ffd45becc7335b\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"ab92fef776225f89\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"a2d22e675acb487e\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"b657997ea1c730bb\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"6c92a95bef91e71d\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"220100fa483354a0\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"a0be37e0af6d104d\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"64259f886dde9776\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"500500efd5811786\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"95122df15b6e3e96\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"9cb12f97f4c8efdf\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"2ce647b473b123bd\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"a29793b99e03adaf\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"3d307e5dd7cdcb64\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"5ded4ca5b1299f0d\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"f32656e29ca9c6c8\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"7e3760d85319f1d1\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"25ac8ceb54adf867\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"67934f4c16b4701a\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"6f606f54d52b9fa4\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"2d56c73c548cb374\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"6fef65bf6a25e8a1\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"4cf226a98536747e\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"7cebe29daf37f9b0\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"d78247d382dc0260\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"457c6c7271b0a6c2\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"5579423f7c2776d5\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"5266933f85ac4394\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"de236ec6becfec2c\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"4c7f94e3e9bc9558\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"03a858183c11b6fc\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"5e1f84bcae8e2e8f\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"46afbc163f88fd34\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"6e375bf2727dab32\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"f40c69d9b1ae34fa\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"897777c4aa1a7025\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"7bb33d68fa617cbb\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"ab3cb756ffb58f48\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"6f1a016b19bccfb5\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"0dd7708826b78eee\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"80eef26dea05b534\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"3ce0737049a808a2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"aea6202b703fe0bd\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8c55daa9699e9b8b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"51fdf920f5ae0a8a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"26c6df36e3d3684f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"925e7ede835c9063\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"c63997de540acb81\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"c24147b9a7909572\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"9e95693d963e00c2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"7a30b224e1ed6674\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"5147b3152e4d6651\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"32b7e9d2422719e8\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"ca51ec7cc901268a\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"52ae594dbd752a95\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"5e083ba84fbf3952\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"4ba92eeea8662497\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"6dc199e89b47b6d9\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"8568676e861dfe9c\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"e33a4fc124ce8773\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"cd2cb3a557b4b288\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"3bc99a0b57961f94\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"7c817a38830a7868\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"50876d1a3234f15f\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"a98201631b711cba\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"501bee5f7fa36cd9\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"16258a485378cb8d\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"6e72f09b6eecddd4\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"8d97cce6b9cef95c\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"4556c5c9a3a7c1f2\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"88f00c887568ebf5\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"d41b59fc877bf344\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"e217a2a6facc2e75\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"0d2c81154df31b9e\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"e7733d14e1c7cd1c\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"e117765b46f7ff12\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"92fabf782f634936\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"a3e0c9de0f6c5fbe\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"42ddb30aa680e03e\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"2e9c5f159282f158\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"6623b194ee8904d9\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"4f075da51a436ebe\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"98edfcc44f866945\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"8815462443e8f60d\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"cae25e7247a352e8\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"7b67652ba702bd73\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"f1a68982b0770333\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"a03796ab6964173e\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"b633f5fd4c0dd8da\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"f15653bd26a2d050\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"c39876ab79874d79\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"56080adcd5b67aaf\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"e0a90c2cca670dc8\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"46bd757ffabb3e37\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"0aa7c6ae9b24c209\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"d97e9ce0e2e65191\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"7ba6f1340336e2db\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"f57caa3b93eff223\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"d2c5e68baf137104\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"9ee15474df8b951d\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"9e5b14c7f07f76e8\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"4f120acac2c88f2e\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"191833cadb1183df\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"b2be721ad34e0b71\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"92c92415d0165ceb\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"d1a71fe35f08fd53\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"d16b844d875e6e5b\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"9b377beb2873cc8f\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"0d90223124cc7d3f\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"226ee0ea31c502ba\",\"/knowledge-medium/src/plugins/recents/index.js\":\"aae0a0e056266876\",\"/knowledge-medium/src/plugins/recents/target.js\":\"3dbdb765e7d3ff5d\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"3d93dde8538e4774\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"e9d64012d2f224e6\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"73bab8889aa52182\",\"/knowledge-medium/src/plugins/references/index.js\":\"b4087f2c367909a4\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"931d804944f1ace8\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"7847c3c6dd0da888\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"cca8092c357fa405\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"52e1f20de5742363\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"bdcd6e18a2c84afb\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"b4495894eabde820\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"0e620f6e26a9e0c1\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"5ce767d8e8d37853\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"beb388ad742a7f74\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"75cb92ca5c0eb0b4\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"35ba4ee4f03f11a3\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"1d5c8b535299a4b1\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"5903f499b54b5d67\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"e05f4cc4f1349130\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"b18e81062466c4d7\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"8a515cfe47af6578\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"84242bd33a704ad0\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"133f020f2ab42f67\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"e6f003def80ee1c0\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"ea67d5108ecd9069\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"1127fa5a6ba18615\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"5d057b5eeb065e60\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"1da7cf685300afb4\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"132a2b8ac0de52ec\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"29484d6e8361e30d\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"749aa78256c55105\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"ecb820e5b82747f4\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"ba35308035e30c37\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"794383b8f22d0b5c\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"32f276dcd481a564\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"842f4a494daaed48\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"64217cedc1a4cb0f\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"7379a17efcaf05f1\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"6fe7b652dbb1bd55\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"a3a1eb42b6aaff59\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"50b7374cf947aa96\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"78a59ca8e3d8b22d\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"e8956daa22c53f19\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"cf879138b25e36ab\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"b4a7a1f0ec585542\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"46a3521e8c5d6806\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"1752fadddd757485\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"bdb55d5666cc3142\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"ab15874e48557026\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"628d3f99cdba8b9f\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"b7de0bbda4d4d82c\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"43cd69fcb756ab37\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"5301bc1288f75971\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"71e609d48cefa1f9\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"811279926126d0fd\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"bce854faf96eadbc\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"2f01460c0592a7e1\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"af3265f1bb9c6960\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"ea8b31139e369764\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"bc12d4e0c6519405\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"56632b3beec76d0d\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"5cccc6f9137dfd8d\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"687ebf94af2e97aa\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"95a62fbab033b633\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"559ea9eddfede994\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"75eca9e49df8b522\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"92d1f2c6842115c1\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"bbe6d7b54be514e4\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"bdf2bb1fec507323\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"8ce685f7025ae2dc\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"d2d802262776ed54\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"53f5928bb985db2e\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"f5f33aefa2374722\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"e211ecdb5dd5a563\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"20f90372a5816647\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"38df7222382bc4c3\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"fa4dd3b7ac4da18e\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"3a70ff122f1458bf\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"89ea60f888526a4d\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"f7b3717b05ada839\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"aa97819fbd7eb347\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"ab80b07247c5bb07\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"8e078576ec842500\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"bc36925d5c727eb3\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"6a405fa31f117a0f\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"3d6e7d73d49e6522\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"e2a91e340f81f442\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"bbb97a40449b5293\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"619cac5829197ee0\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"46365337595b787f\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"d32d4ea7828da93b\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"8fb88138054ab98e\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"2ba81433c6753390\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"98d76ca9eeab5beb\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"b4c55ffc344b208c\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"abd1a6fd9449e23a\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"d8b8c0930f10da50\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"a5ff34110ea4160e\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"86b6a9b8ae8d7ded\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"19621189770d4a74\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"c4abc25cb97bf9a6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"4e7f8b08693cf383\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"0684771f51fb85ed\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"02b002c28bcc1195\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"4e766e93a1ad4bb8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"322bfeb7fe667231\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"3b9261bfe25e6c37\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"28f16b4a6ac0254e\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"aa7af45f4457d987\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"ff1751d97be38dd4\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"2735f28cacce7802\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"a526c4103c618fb0\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"b43e63dd6b9d18fd\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"bb7431ea98c0f7ac\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"d065985c2639df03\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"152f4541f5858b5a\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"e9a155ede9811f16\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"4ecfd3fd286a0b7a\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"f993ae8b4efc0844\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"c5874a2380308f96\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"0a7276d2699833cc\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"c2a4e838473243e9\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"26df6ce668a0aa5f\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"c858865de3ca4e6e\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"515125e19112f0f6\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"6945b5965d192ca3\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"bcb4d1e7da09b54d\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"1fd08b3560301dc4\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"c615bfd1f9b96d3e\",\"/knowledge-medium/src/plugins/tables/index.js\":\"be37a198ca1e1efa\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"001de3a7d616d28c\",\"/knowledge-medium/src/plugins/tables/model.js\":\"8c6f00443588f255\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"982255cea42a516a\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"ee2b2e2e794e962f\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"1eb4240cec4f84ab\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"dd78eda556e7bc07\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"8cc16fbe2e1ddb7d\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"ca4060b6ead856e7\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"f6cb75cfac5ec427\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"6df2a6325c03b394\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"16733b3071051f2b\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"45e0dbdbdc570ef3\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"b1bd547c5bb77eef\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"35deb177f1cae4f4\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"f94cc617cbe5028c\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"ba806f60597cc48b\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"809903c54890a9e4\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"d702e6c6780145c2\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"4631973d16be4ef5\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"22a5259e43c81d31\",\"/knowledge-medium/src/plugins/todo/index.js\":\"99b8a9bab2c2e42f\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"dd5742c2c6a2a6cd\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"da85c4bbf4f890b0\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"3d50bf026fa3380c\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"1e842165a1ee2577\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"5d2a9f79442009f7\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"5315cd19408b0974\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"7324270fced019c8\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"28d4222e444608be\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"2b1678ddf38b08f4\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"8184993e845f30be\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"e0528c80ca426bfd\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"abaae051164bf1dc\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"6e7ef089df8ebf7f\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"880cfe67c1be92e3\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"4fcd15f05b14d2a2\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"6647db8f3b5e15ff\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"0781e029663845b0\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"b8e13d3082e4e0df\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"6baaf7a870213213\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"ea8638c70391d9d0\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"6552cff9f6ed23b4\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"92d7d0ad89fcb5cd\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"9b9229401bf8cf62\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"2698bbeb354866ae\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"6706dc8721938792\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"b65d086f0edc0ad3\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"961c8b1fddd3798e\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"88fc115cc7f992ff\",\"/knowledge-medium/src/registerServiceWorker.js\":\"8e75ee32a576e499\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"a6cd019106fc643c\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"7e7bdfa4c38e791f\",\"/knowledge-medium/src/services/authStorage.js\":\"d26867514212e5ce\",\"/knowledge-medium/src/services/powersync.js\":\"e39c8096a2324780\",\"/knowledge-medium/src/services/supabase.js\":\"68bf9397315f7fa9\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"4baca76aa6d8750e\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"541f909dd0272151\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"a5cc434771c44db8\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"6cf3b416efa00333\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"384fc1a454ab177c\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"4aa569dc1fd2d780\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"13761aedbb946c97\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"3bd89d7bb55ced00\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"3b69c9487406502c\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"53b4561a18835789\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"d51070e3da87d3ff\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"92945732647c5163\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"7aceb569ee06cefd\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"4820d74278c81b28\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"fc57d663dc7e1d24\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"6af76ee989720828\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"27ba144fc01bf976\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"9e7cc01b2c0ce360\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"d7db46a42f7a8701\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"e8503b8f567e257b\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"519a0e5e293c6839\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"082eede145bc9a78\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"b6338d1747cac152\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"1a5ff6d057f454a5\",\"/knowledge-medium/src/shortcuts/types.js\":\"daca699523956cbe\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"05f72b735527bdd0\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"dc7985015eb62c17\",\"/knowledge-medium/src/shortcuts/utils.js\":\"8ef5e8f78684358a\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"bb00920076582648\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"8145e51cd7f4c1b9\",\"/knowledge-medium/src/sync/byteTransform.js\":\"5a0b0d1cc14c9dd8\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"ffe6714cc94fe7f8\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"7836e882431e040c\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"85c0e4418bf57810\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"464bd8e671fb7273\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"49df3c606c20f185\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"b4eb2870ec2a277c\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"085809058fd73e9c\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"2c5a34eb467c9c25\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"1fa68e695bfd2e5a\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"a538bd6f14b3349d\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"fdcf535b72d1c713\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"fb49fbac219633d7\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"2939831b047dff0f\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"5eb8a7f588c8116d\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"b014e461a19a4045\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"aced3142dbd03c37\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"3b79e6d21051c103\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"6b2dfb0675f5989e\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"e3a4bc0d71068fd6\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"b9f4852118b49664\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"df2cdd366a7ff7bc\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"0dbb2742c5b856e4\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"cddbd8f382e6df76\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"5c49171d36e6d78e\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"920eba077866462f\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"7d1f1151342622f5\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"da0b2c60ea265870\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"cfa103e3f9b4aeae\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"eac02113b3a50b83\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"fea6f0d9bac8f7f7\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"4aed4683b2e35912\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"bb56ab687d9cae8f\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"4205fbf037549047\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"a63675c9c8466652\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"4e936a38bfbe311c\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"b9e9309cf9a3338d\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"8bfa4899f35231f8\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"6d041db3222a00dc\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"fba5914ae6e68144\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"22eca511dfff9371\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"496aa24d078fb927\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"b3db17913ac19c80\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"705110907efcd8ff\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"e13bc3cc8d4a3275\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"31b260c6ab49ebdc\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"6be4b8e07fc36010\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"a01ad9bab2bd8baa\",\"/knowledge-medium/src/sync/transform.js\":\"85ba8c806de8a09f\",\"/knowledge-medium/src/themeBootDefaults.js\":\"bb63b4b6fcaa9a84\",\"/knowledge-medium/src/types.js\":\"1ee58b48a7a16f1c\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"03147931d8c5fb7e\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"409cf653c46bd86b\",\"/knowledge-medium/src/utils/array.js\":\"48811484d3181a77\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"8777b46677b521d4\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"d8b7c01f1586c7d8\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"76e1debd8ca0f4d4\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"a5079d0ab893e999\",\"/knowledge-medium/src/utils/callbackSet.js\":\"b5197b2dc5e8227c\",\"/knowledge-medium/src/utils/clientId.js\":\"9f565a51e3b7ef3a\",\"/knowledge-medium/src/utils/codemirror.js\":\"1e0bb59e22d2e91c\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"c6fcc46e5f7cf758\",\"/knowledge-medium/src/utils/copy.js\":\"cc946c36e321f8dd\",\"/knowledge-medium/src/utils/dailyPage.js\":\"2f31356a373ee5c4\",\"/knowledge-medium/src/utils/dbForensics.js\":\"fda16795e44647d4\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"47d7dcae4bb17ae4\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"87307fd0d3066d1b\",\"/knowledge-medium/src/utils/dialogs.js\":\"b2e39432efd61b9d\",\"/knowledge-medium/src/utils/dom.js\":\"24c5221ced610fa1\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"2669ddce8179d12c\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"35c7f268a563b7ae\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"6b37eb376bfdf5bc\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"1ec9e6118ea5bd43\",\"/knowledge-medium/src/utils/flipSlide.js\":\"c8608daa27bd27f1\",\"/knowledge-medium/src/utils/fnv1a.js\":\"6174b9fcb226a507\",\"/knowledge-medium/src/utils/formatBytes.js\":\"3b54c3e6336c2737\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"8c35ad9bf8ddbe10\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"1293ed5017e21802\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"2419bc3802b13491\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"a29e3741b2efcc9e\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"292a2bf92c8d062f\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"7e92deb53c436ee8\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"00df69a7a43a7db6\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"caef2e75561de832\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"3545f9bfcf82eeb1\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"ea583340c6ea5be2\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"d8178c450d95efb2\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"6a9a4e6fdf3846e5\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"d74204349e198f58\",\"/knowledge-medium/src/utils/markdownParser.js\":\"7599987e8d37dbe0\",\"/knowledge-medium/src/utils/memoize.js\":\"ccb535f61b27a00b\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"a95731e91fee6efc\",\"/knowledge-medium/src/utils/nameList.js\":\"09f42617d5b34bb5\",\"/knowledge-medium/src/utils/navigation.js\":\"17536a02856dde28\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"085cfb8daa243120\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"b81443ec1a0aafd8\",\"/knowledge-medium/src/utils/panelClearance.js\":\"ed17ccb557145edc\",\"/knowledge-medium/src/utils/panelHistory.js\":\"ccaa24b58b72982a\",\"/knowledge-medium/src/utils/panelLanes.js\":\"f2bca5084f8c70c0\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"a2e5e7426f668a3d\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"ec1ea34e30eb7b70\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"b51e59cbeddcba53\",\"/knowledge-medium/src/utils/platform.js\":\"e66590762f5d55e3\",\"/knowledge-medium/src/utils/pluralize.js\":\"31d2aed949270a42\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"fa7a31971e2c07b9\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"169c1a8dbfbaccbd\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"64b17ac01ef64227\",\"/knowledge-medium/src/utils/react.js\":\"08971f6939356637\",\"/knowledge-medium/src/utils/relativeDate.js\":\"df7cd1c5493e770c\",\"/knowledge-medium/src/utils/relativeTime.js\":\"f77e73eadb9a68d4\",\"/knowledge-medium/src/utils/renderScope.js\":\"a60acafc9b80246a\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"768c66f8261e7ebe\",\"/knowledge-medium/src/utils/routing.js\":\"027ef0052b51ffea\",\"/knowledge-medium/src/utils/safeMode.js\":\"9fc957d9b84a8d99\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"478c720455eddcd9\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"19a7a57590c809a9\",\"/knowledge-medium/src/utils/selection.js\":\"88bb5fef2305edb3\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"8c18a69d03487f24\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"166a1ebf9229463f\",\"/knowledge-medium/src/utils/state.js\":\"8d894d320949a8f2\",\"/knowledge-medium/src/utils/string.js\":\"b869317aebdbccc3\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"daa6842a927a0a85\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"a9c10659f008d1c4\",\"/knowledge-medium/src/utils/toast.js\":\"8b4b38acb68faf81\",\"/knowledge-medium/src/utils/toggleStore.js\":\"61e7ce5c19d80148\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"389c85465a24d2c5\",\"/knowledge-medium/src/utils/userActivity.js\":\"a1297249f1b3d4ca\",\"/knowledge-medium/src/utils/viewTransition.js\":\"ef52730b457f1c61\",\"/knowledge-medium/src/utils/viewport.js\":\"2bbf5a89e1a2a470\",\"/knowledge-medium/src/utils/webLock.js\":\"38529377adfa0a1d\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"2acc3c908b2cb355\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"9fad3cfdda1533c4\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"a8f6e12a99bd0a95\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"ed3ed33cee418efa\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"06e481f2fd70a39d\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"44b6f42f174351ab\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"5bdfc61550f59ee0\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"0c0af31278cf2f6d\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"721c6bddefa20e54\",\"/knowledge-medium/src/vendor/react-dom.js\":\"6c52bba947454ff0\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"f3b9d7f289b7be8c\",\"/knowledge-medium/src/vendor/react.js\":\"3187f6c0c2d1f148\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "1e3b1b032b8a-56075e81",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"41c456b1dbe6172f\",\"/knowledge-medium/index.html\":\"41c456b1dbe6172f\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f5f3c1f9095cbd20\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-C2fFjisF.js\":\"f1c1f6b5dd0dd0b5\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"4712540c5775f0df\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-B_cuvvKB.js\":\"44459f08697add19\",\"/knowledge-medium/chunks/FacadeVFS-B1F_qK73.js\":\"6c22df16850b73e8\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-D8XZ-KsQ.js\":\"ad31619ec4bc5ab5\",\"/knowledge-medium/chunks/MemoryVFS-CB9VABpi.js\":\"8f4c199f376260ca\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-B_1vuhmM.js\":\"e70d2d0495b06198\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CDDNmFfk.js\":\"63ad087fdb5fc613\",\"/knowledge-medium/chunks/Preview-BgXrCUjS.js\":\"42f88791da347895\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DqsX_e2y.js\":\"0574a503fd062b86\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BKWuA3xo.js\":\"7f2040fedec4f9ef\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-Civ3uYW6.js\":\"d10fedca32545ea4\",\"/knowledge-medium/chunks/freezeExtensionImports-B-UNRzGE.js\":\"7228774295d3f697\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-2JIaBAUC.js\":\"bbfe11a0f82074c9\",\"/knowledge-medium/chunks/react-9LWSkwSV.js\":\"03f4c9e442277d4e\",\"/knowledge-medium/chunks/react-C13tQpEv.js\":\"b3036fff9bfb6d81\",\"/knowledge-medium/chunks/react-CQDHEdYk.js\":\"62c8b3e50d183e3f\",\"/knowledge-medium/chunks/react-DO9yyEyP.js\":\"c2e0cc9fd18e9c5b\",\"/knowledge-medium/chunks/react-DYzszYbL.js\":\"f1d4e40af9fd3d02\",\"/knowledge-medium/chunks/react-NOSNHKYM.js\":\"cda2f152e4673720\",\"/knowledge-medium/chunks/react-Ym1eOcfr.js\":\"a811adb1952ad37c\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-Ci5Ost3W.js\":\"abe400a3ba150b53\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BNRHtXF9.js\":\"65d646cbe976f103\",\"/knowledge-medium/chunks/react-dom-server.edge.production-D92riFl6.js\":\"e91954ae6ab5e5bd\",\"/knowledge-medium/chunks/server.browser-_Zd2yLdi.js\":\"9b9770b0fccdf367\",\"/knowledge-medium/chunks/textarea-D4LSVDCe.js\":\"db203c0b4e61c97d\",\"/knowledge-medium/chunks/ui-BJsNwzpW.js\":\"b10bf3649fbc550a\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"d2290764711f28dc\",\"/knowledge-medium/src/appUpdate.js\":\"8f88d1bff1fe5488\",\"/knowledge-medium/src/appVersion.js\":\"25da2e377c5f2499\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"15c8a4bcb8507369\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"8a5157b58574cdcd\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"21a6d7281e12e24e\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"ea1d8fd372229bc4\",\"/knowledge-medium/src/components/BlockComponent.js\":\"3e147d20d68bb853\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"cc40aa3bc6fc3faf\",\"/knowledge-medium/src/components/BlockEditor.js\":\"0d50cc696d05738b\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"263cf9eddfe05776\",\"/knowledge-medium/src/components/BlockProperties.js\":\"fdf10a51877be222\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"dbb8b6fb8cfb28fb\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"168aa027cc08591a\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"71297340046d07f1\",\"/knowledge-medium/src/components/DividerHandle.js\":\"b14566816264fd11\",\"/knowledge-medium/src/components/DraftEditor.js\":\"7bb0c643861f0a04\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"06d580a5613586d7\",\"/knowledge-medium/src/components/GutterPill.js\":\"698e1a7a8e5e32ad\",\"/knowledge-medium/src/components/Header.js\":\"83c650b01d491ce5\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"aec8ccaa6909d909\",\"/knowledge-medium/src/components/Login.js\":\"8da92a156ab67a89\",\"/knowledge-medium/src/components/SourceReview.js\":\"746f44779884c8c8\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"eb664bcdb087f881\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"f61a212398b51c87\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"4db22b410e039c2e\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"015063a5fdfebef8\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"b1f8b8b761e6039b\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"495ab48e15866929\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"948fb4ef7fdf6091\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"497a5d57743f9c7c\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"f28def3d5759a5ee\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"c175dca4d19e4117\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"7be4f497e4cc99a8\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"d2110edf76743feb\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"41f582d2460e83c8\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"cd323f976465eb95\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"d65b537d26cddf72\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"0eaed456fb88c128\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"54f99e310bf9e358\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"c4debfdf860fbce4\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"272f6cc7a4fc16ea\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"8d784ced0e9d28db\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"366f51fb6dd2bc6b\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"931901d2eee13ee7\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"f22fd6823d38ac78\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"5961814092e6cc67\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"4a0561f91124183a\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"26691ceedea101e8\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"d3ef06131e2dba7a\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"bab2ddb40855f2d0\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"b8dd87ba1d8da2eb\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"3dc13c1d6db221dd\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"14c250c274665aba\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"ca2a6ab1b5d5c24d\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"daa03802e9b544ec\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"9b094f2472b87bc7\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"4355011ab6c94e3b\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"2ebac6e6c9fb0b34\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"01aa1fa788b61bcd\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"9b78029a95cba614\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"7cfa2c74d1a97a82\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"627cfb40a77eb1d3\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"b751428abdb50bd4\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"75bf0bbc85d81599\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"8c5143e3319c6e65\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"f551f956de8cd9a4\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"57ca32591d5b9e6a\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"cc7478c204ea711a\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"2a9f8867c8b35660\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"74869a812ac89a3b\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"a4962a2e6c064812\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"2f03a1f83b7974e4\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"435bd92363850580\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"5787b473b5d983ea\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"0b1a8888e309011d\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"a7114ebd0ddb575d\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"6418c3031cc7a8fc\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"222f57918eba2de6\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"494ed804fa41408d\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"115c261ccbb0cf8d\",\"/knowledge-medium/src/components/ui/button.js\":\"0d0f9cb8925e21fd\",\"/knowledge-medium/src/components/ui/card.js\":\"87e049cc2cf607bf\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"cb722f38dcfb7377\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"fbc1ba0317ed4d68\",\"/knowledge-medium/src/components/ui/command.js\":\"ff62563cf7d11e05\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"b76f246b5dcc7ccf\",\"/knowledge-medium/src/components/ui/dialog.js\":\"6cb54db57d821c9d\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"cd8cbb546d35556e\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"84f27da14320bad6\",\"/knowledge-medium/src/components/ui/index.js\":\"3a6e0ea13542c420\",\"/knowledge-medium/src/components/ui/input.js\":\"db5d25b3b3fb7968\",\"/knowledge-medium/src/components/ui/kbd.js\":\"fa9c83b3eaf4131e\",\"/knowledge-medium/src/components/ui/label.js\":\"33f6efa0a5b7121f\",\"/knowledge-medium/src/components/ui/textarea.js\":\"d25c5d32e9f8e470\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"c9fb839095bda9df\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"88bab11d6816a60b\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"bfa8fed0f4396a3a\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"2f8b5a735ec15907\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"03153e8d519fd6ad\",\"/knowledge-medium/src/components/util/error.js\":\"4231be896f3fbe8f\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"ed8360237fc063b8\",\"/knowledge-medium/src/components/util/suspense.js\":\"72a431466f77559e\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"192164169578c8ea\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"1b5e5510ad495d26\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"fc841954d46c7493\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"70419d18d386a9fa\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"f23a61f5fa5243a0\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"adab3042acf56633\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"31da0e1a7816beed\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"d64a58460eac3b96\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"fb9e910c2f972f21\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"fc70df18b7ce7143\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"c047eb7717441b81\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"18c491eb8d73b4f6\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"48270fc865d20747\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"5cdbe241f113306a\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"64d6f8975a8179c1\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"e6c21148165e3666\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"71df5d4d15b884fb\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"8310fa14dc9590ec\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"8d6a0771eee296ae\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"2db6a604a3fa3d35\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"d311f03cf744c5db\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"06f1e48d5577d25b\",\"/knowledge-medium/src/context/block.js\":\"a7a45f08f2a9ad67\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"ea5c88eec634a8ab\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"f8ab05fc712feeee\",\"/knowledge-medium/src/context/repo.js\":\"411cafa262d32220\",\"/knowledge-medium/src/data/aliasClaim.js\":\"1d72cdcd0364d173\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"682ff589f3c00462\",\"/knowledge-medium/src/data/api/blockData.js\":\"6fa91f413467ebc5\",\"/knowledge-medium/src/data/api/blockType.js\":\"bf6f322989405600\",\"/knowledge-medium/src/data/api/changeScope.js\":\"2c8e264b5dd5bdee\",\"/knowledge-medium/src/data/api/codecs.js\":\"45c8fa1abbe40a73\",\"/knowledge-medium/src/data/api/derivedData.js\":\"198d0a770b308055\",\"/knowledge-medium/src/data/api/errors.js\":\"32c7285b582253ff\",\"/knowledge-medium/src/data/api/events.js\":\"b5083230a5fb7134\",\"/knowledge-medium/src/data/api/handle.js\":\"be3b58a2e2e5e2f3\",\"/knowledge-medium/src/data/api/index.js\":\"6d0bea80638e57b0\",\"/knowledge-medium/src/data/api/mutator.js\":\"131885163228c5e5\",\"/knowledge-medium/src/data/api/processor.js\":\"bc6d6f3a81e545f9\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"a8c83256e62d8baa\",\"/knowledge-medium/src/data/api/query.js\":\"fa6eb31493544df1\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"10f1f00c17cb176c\",\"/knowledge-medium/src/data/api/schema.js\":\"be3b58a2e2e5e2f3\",\"/knowledge-medium/src/data/api/tx.js\":\"be3b58a2e2e5e2f3\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"8bdaeb6ee92cf6e0\",\"/knowledge-medium/src/data/api/user.js\":\"77e3190ceb1725f2\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"f8a406f638a87190\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"789a7c5f31fec171\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"40304356670d6dba\",\"/knowledge-medium/src/data/block.js\":\"a0d7c665abf056cd\",\"/knowledge-medium/src/data/blockCache.js\":\"acc63ecfdd3d46b9\",\"/knowledge-medium/src/data/blockId.js\":\"35bf895548070393\",\"/knowledge-medium/src/data/blockLiveness.js\":\"33e0130a53d9ae50\",\"/knowledge-medium/src/data/blockMerge.js\":\"fb2ed1ba0fed53f3\",\"/knowledge-medium/src/data/blockSchema.js\":\"6d13ce2235c55af0\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"1934bb47e54a16a6\",\"/knowledge-medium/src/data/blockTypes.js\":\"13731951b121a008\",\"/knowledge-medium/src/data/childrenView.js\":\"145f914074bc23a5\",\"/knowledge-medium/src/data/clientContext.js\":\"05ed54582c44867a\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"3a16c3cc48ed25d2\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"3838fbc152a79ed0\",\"/knowledge-medium/src/data/derivedIds.js\":\"e44d36dfe1c54ee6\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"259e91903cd7c445\",\"/knowledge-medium/src/data/facetBridge.js\":\"9048656ee82cc5fa\",\"/knowledge-medium/src/data/facets.js\":\"1f2b017c907aac56\",\"/knowledge-medium/src/data/globalState.js\":\"edd50964e78acb3d\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"af6931a9293f09bd\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"9a96a2caf00e459d\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"7e116ba313b58c2e\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"6e15af985f275198\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"53236f4fd1edb636\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"0694d62d6b67286d\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"d74a1c2c5edbc714\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"ded546ddd95bc73d\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"f8d72cbf20f79884\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"78339ab3ccd5231b\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"cfda6e00e4894e25\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"7cabcaf2e4dcf1b9\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"0635e55121b1486b\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"3f7b84e1d2fc6c81\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"1620b0196bd65a23\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"b557ef579f7afff8\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"d19e55525d63b44b\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"a720e942384b8329\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"d5dc25e5fe10f5bf\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"6ca5a46d835fc218\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"0b923eb1cc6dfffe\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"418a52cd276ae74e\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"13f2571b07b02ae2\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"0fc8362a01859677\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"388869b1c3b82206\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"e48c60ff0c5ebd7f\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"041727cbb6a845a5\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"5b33af4cce1216b7\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"438c8290171288cc\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"0427b1df17d2abcc\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"ddcb43d03f73948e\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"9a4910e59688e974\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"5f54efe3721ba225\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"9ea1e48425c07fa3\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"6cd8c29862fb29df\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"354e9acf25d89a29\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"c51dd2b9bddf8564\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"66e2b1421a9b45b3\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"e288d5dcb34d2503\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"6536f53572de7845\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"7492f00b9d14c25f\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"d9f1d22d4d330b69\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"120b9caa6cf31440\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"cf7f588acaa48217\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"cdec0fddfd0b8232\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"6536720106522d62\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"61e7c91a68300e61\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"dc3c013709f045f7\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"1c1dff557d9dada0\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"2b75fdd056f9f621\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"c5c019323f4338c5\",\"/knowledge-medium/src/data/invalidation.js\":\"dcdcb665cd049178\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"819e21cd3bba7a22\",\"/knowledge-medium/src/data/kernelPage.js\":\"06f0e11424e98837\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"c1156a84bfe63ca8\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"96c252c5fd4b8092\",\"/knowledge-medium/src/data/localDbStorage.js\":\"0a40226f8c39b90c\",\"/knowledge-medium/src/data/localDbVfs.js\":\"8ad336fea104378c\",\"/knowledge-medium/src/data/localSchema.js\":\"6ffae7a062d761ea\",\"/knowledge-medium/src/data/maintenance.js\":\"a6e6143784c2acfd\",\"/knowledge-medium/src/data/mergeProperties.js\":\"af711765f2ee24a1\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"832f8c915c6aefe1\",\"/knowledge-medium/src/data/migrationsPage.js\":\"d2f7350090564d43\",\"/knowledge-medium/src/data/mutators.js\":\"4f675c40abb0b7e8\",\"/knowledge-medium/src/data/orderKey.js\":\"75e16fd52f2c398c\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"33fd2452ccdef914\",\"/knowledge-medium/src/data/outlineSurface.js\":\"a6e8ed6cef3b82c0\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"41b9bbfff1830c40\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"534f6aa4d6c67c33\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"3241fca665526758\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"1c40f962ba6e83d8\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"a5a29294e489195f\",\"/knowledge-medium/src/data/properties.js\":\"14b6200b8784c048\",\"/knowledge-medium/src/data/propertiesPage.js\":\"75dedd83af060518\",\"/knowledge-medium/src/data/propertyChildren.js\":\"ec3e19cbb5384634\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"97fb91367dc51f00\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"d7a1399c77695396\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"35c6aa4ae92d6b7b\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"57e2c7fadd8f1082\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"5d3c3347d3c7b66e\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"99125c3ac0569747\",\"/knowledge-medium/src/data/propertySeeds.js\":\"d635da1c9e829fdf\",\"/knowledge-medium/src/data/recentsPage.js\":\"6560a6327cbd0dcd\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"a2fcdc26f3dd0b35\",\"/knowledge-medium/src/data/referenceBlock.js\":\"ef11f19c87ebc94d\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"7a2cb2663a90cc34\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"6ba4c47779ae5c67\",\"/knowledge-medium/src/data/repo.js\":\"f1856071686daa67\",\"/knowledge-medium/src/data/repoProvider.js\":\"aaef0345c213a8d7\",\"/knowledge-medium/src/data/rowProperty.js\":\"40e64741e8b7e1c2\",\"/knowledge-medium/src/data/searchFilter.js\":\"dfc517a30e85424e\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"d3a8b1b7d5e67f95\",\"/knowledge-medium/src/data/stateBlocks.js\":\"cf599cea4fde1c43\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"ce90cc8e599cb229\",\"/knowledge-medium/src/data/structuralInsert.js\":\"2c7ed76c80e1addf\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"e74b46855b1f0aa6\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"c3f1b5bc2bc57fbc\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"a1629a263d04dbd3\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"caa7003c3117d291\",\"/knowledge-medium/src/data/targets.js\":\"24ae16d420295bbc\",\"/knowledge-medium/src/data/typeColors.js\":\"7455f16c50dfdfe0\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"71aadd123e63a173\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"d81848ae41a6e75e\",\"/knowledge-medium/src/data/typeExtraction.js\":\"35c2155ec546fb65\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"d2b5b317fcfd6122\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"1d8b1cd2a512eeed\",\"/knowledge-medium/src/data/typeSeeds.js\":\"eef1fdd66a614af3\",\"/knowledge-medium/src/data/typeTagger.js\":\"bb9ea60090317894\",\"/knowledge-medium/src/data/typedRecords.js\":\"7dda271340efbc96\",\"/knowledge-medium/src/data/typesPage.js\":\"5b48655c7be2031d\",\"/knowledge-medium/src/data/userPrefs.js\":\"3dc134f2a69d9f59\",\"/knowledge-medium/src/data/userSchemasService.js\":\"eadd4e1f6ac494d4\",\"/knowledge-medium/src/data/userTypesService.js\":\"325c44ac357a4f0e\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"48c5a915e856665e\",\"/knowledge-medium/src/data/visibleChildren.js\":\"5ae8b10a216f70ab\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"6e529b7af878247f\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"db4d4528c36318b3\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"b4ba2c7e1510447a\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"0dc4107e7a76e7e9\",\"/knowledge-medium/src/data/workspaces.js\":\"25de22773b943282\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"622beceb2e0f4729\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"ffbf2afeab01a870\",\"/knowledge-medium/src/editor/atTrigger.js\":\"4c058516f47d4778\",\"/knowledge-medium/src/editor/autocomplete.js\":\"5d527b9e108a7b29\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"0ff991b510a66674\",\"/knowledge-medium/src/editor/contentFlush.js\":\"a8cffa9a52b06eaa\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"d4d70f223e7beb34\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"c0da22406cacbed8\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"c95c74f323fba86b\",\"/knowledge-medium/src/editor/insertImage.js\":\"55f9b62163bf0bef\",\"/knowledge-medium/src/editor/openReference.js\":\"04da18fde85679fa\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"c282af656dfeb653\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"e8e5b31eedae1d98\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"795ebfb9be6efd08\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"ad65bd409ebd5739\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"42efdebe49220dd4\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"1811460008347759\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"2985ec83cc5be095\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"b33c2687d35bbefe\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"b3a644960a657dca\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"ebdaa50118d12239\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"5c8066c36240852c\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"76f0902c664aa8fe\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"52618b0ad296b35b\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"31acb6646215b0c4\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"8caaa36bd17705f6\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"1874d9a5cf39592a\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"0a3af5c3c288c346\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"d0a4f20cedfdf03b\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"38261b58c11a7b2b\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"3e233d29f7c10999\",\"/knowledge-medium/src/extensions/core.js\":\"706f181b080a479a\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"3216d01cc890add6\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"39b4216c963263c7\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"31fa5f0c240b312d\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"11da982c9313866e\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"a5e49d72e1304afc\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"5dcc86a407353e5b\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"186b199097d877ae\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"666d901ac5a3dc17\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"2e9819b9917e44cc\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"55a771a27c21175a\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"c88f0688521db351\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"4f6e7df11d7b5a7a\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"78202a774a667ef4\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"16fe0af939b53e9b\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"2d6085e6d60eaa35\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"27ded29e4d365793\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"fdd6370d237a52b0\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"c1aa68183987f0f4\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"ff06d21df6dcb0be\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"fab50ff0d09c15d2\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"e90874805f3bf40a\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"411d742ef104bf27\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"7e299a31d3db10d6\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"e15ee601bfa82bbb\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"dee4d99e7ab59a08\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"2dc845dbba4bf366\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"ef76b57e568a064a\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"22a89c55c752637e\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"0a17f316c4df74bf\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"535a2e46ea337a04\",\"/knowledge-medium/src/facets/facet.js\":\"f2008d740b8249e2\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"c0b209438abd583a\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"18ba1f3a5f235388\",\"/knowledge-medium/src/facets/togglable.js\":\"67bd00185cf2c6cd\",\"/knowledge-medium/src/facets/variantFacet.js\":\"0cb2917ea2fe841c\",\"/knowledge-medium/src/facets/verbFacet.js\":\"090053711b214af4\",\"/knowledge-medium/src/hooks/block.js\":\"8636b80352a8ea3e\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"afd4d8ede868c311\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"4b3df9b5af6a0820\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"b22a93c87bc54b82\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"5fe58a90e5abbade\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"91787a848629068d\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"0ba8c36cdffe4770\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"34d67f7707cf92cc\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"d3e10758f6615aae\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"29e6dbc2b6273880\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"5f7f73abf2ce9bbd\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"d621ee9ba12b9d36\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"e0818d18415d93ab\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"6c0581453c626980\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"efe749e42eb3020b\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"a449dfe6a70ebbb9\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"0da91171ba5493d8\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"4a35e918ef2bcb7e\",\"/knowledge-medium/src/lib/utils.js\":\"4f26d3ca23721d4f\",\"/knowledge-medium/src/main.js\":\"991900038b1f8675\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"0d76ea4f6fc52468\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"74b1790d08a3619d\",\"/knowledge-medium/src/markdown/context.js\":\"ffde9ab8e34addb3\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"0846e58dc89b4c8a\",\"/knowledge-medium/src/markdown/extensions.js\":\"79d06db38af85a11\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"47dbaf580d2eb1a0\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"7705c483ec8f9b0c\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"e57068fcf1d85120\",\"/knowledge-medium/src/minimal-editor.js\":\"6103a056f6ef5911\",\"/knowledge-medium/src/paste/armedCut.js\":\"199b97e301c16538\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"644b6c74c687a214\",\"/knowledge-medium/src/paste/clipboard.js\":\"a13e09107ef5d4fe\",\"/knowledge-medium/src/paste/decision.js\":\"9a9e35f20d9d6b8b\",\"/knowledge-medium/src/paste/operations.js\":\"1a2e1ce7c76371d9\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"885572a394fe4771\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"80962eaeea7a62a8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"2f9b53cb20400c21\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"dc1d976f34761241\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"2359ad3e10343f46\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"119e6d40f45868a3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"78a2c9dea4be1941\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"6b120bd0037ffa0a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"b31073f55dc15f7a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"aa956b6e4b59388f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"1d9c87478e7add9b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"e83297ef30b29368\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d41ec9cbee3abc01\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"f79299feb59f56e9\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"68cd8a6cb18dfda8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"e002029e25edbe04\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"c518e156249261ec\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"4baff0c04fa93843\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"0a1cedfd9976f948\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"5e84641a966ff0fb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"da8c3cfe0b486cb7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"0076440c3b2063f3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"cc7e2fbc33f6a24a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"e4a30da51e401e95\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"d766061419d997c6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"33957cc4aa0e5340\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"372e0edf91036fea\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"3303495b2d536c3b\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"71669d952829110a\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"e4daafe2371e3b7a\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"73b87b8190900f5a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"d11db9ed75c06185\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"bd0cbea992a78eef\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"865ccd3378925f5d\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"78a89da43fbe40a3\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"8ab650f2a0b490f4\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"39d4296be2d645b1\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"909c468734ca230e\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"a23836ba0993ed60\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"a422e05467c97799\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"5e0303d83ae375c1\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"b7b6714ece56332b\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"2cd2da9a2993f001\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"aa5cc9e50fecc990\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"aee2e52aab863e55\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"9e2fd8f76f9a6bb8\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"6696c59f57b793dd\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"e4326d5f699bcb84\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"4456281c9c8906e7\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"f4abe6a6b1849e47\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"72e58dabe70bc1be\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"1a9b81126779a1a2\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"6bb589e8cf1258d1\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"d68495a8acf546b5\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"6a4c6be1f14d0a04\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"5ffdc1a39e153531\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"697a7cad8d2ff911\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"4f1c08faeabd4cf5\",\"/knowledge-medium/src/plugins/alias/index.js\":\"4692bfb034e237e2\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"35ef5d8452e21f8c\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"fea0ba99c2c9f1ab\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"bd1226fd0aafad91\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"d344c246f084201b\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"a41a3a476b75ffe0\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"43c8bfffd00fcd07\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"532f57c0424337b6\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"ce7212a9401fb211\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"b9910c1859522c2d\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"1afc9565c0d52f32\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"5832a0dea0840f5a\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"aa01d46a3a6c7a9c\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"e73a0402c43abc44\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"02338cef1e51e541\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"4f4f9898024a6ca4\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"274cf04951aa93f0\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"4706a228e5d98ccb\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"158716a04b6413e5\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"47c7934b79c84389\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"6ed2a67acb57d7ed\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"261b9a77c9d837a2\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"52d010e0230bf609\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"7661377b7b8a609d\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"40d0b6ca0905f421\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"069156b95e5044fe\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"784325a01f9d3825\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"bf71393930e84d9d\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"9660d646f665adb9\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"3c544fd8374a7bcb\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"93b3732c1b4e8c91\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"83fcc5ffe0324a05\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"45867f6f8818e532\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"76ccbeff2a89d4fa\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"9a5e5c79f6cab5ec\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"18a12dbde112e69e\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"20dc42c5ed68ae62\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"69dd4d96f536794a\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"199af4da75891fa1\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"567e4fc5ffcdd657\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"b58df3865ca227d5\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"68f3d4f2c20d566d\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"0fc1126a5052b060\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"fc9c43e804bd57d0\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"f00a4466726f14a6\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"afb4cefb3074737a\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"cb1fb97a41363f12\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"7a02472466f9fa78\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"5a4d5126985835cb\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"f25aade41facfa34\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"50595237ff2205a8\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"a4f2bc420e899b53\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"d10de3b735616b3e\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"52d49e35a530c88f\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"c321b878e85adb10\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"cec758d6a287e171\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"3dbc7822ea912300\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"b9844a386b0a20e1\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"84833620fea2bf5a\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"aa9298276db30a12\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"dc58d63997d9c892\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"bd1a716c4a0ba081\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"9662a80aebf7a2e7\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"e0d5026d5c78a5e2\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"99a3111be334e8b1\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"07d2d96077af4d34\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"6b8166af37643eab\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"aa9835cc5d48de0c\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"2b2fa03685f9bddd\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"6d7809a0c9064f3a\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"f3e51b4e53c42235\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"c8d31ce9eebab0a6\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"214e157f5e7057b0\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"787c3d620a098724\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"d4a6f6e8e920af9b\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"a67aac4b4ea300a7\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"602e21828ae89ba4\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"3484926031201637\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"c510449c6ffa4671\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"6f44345134446175\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"7d1fb6160a818782\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"d05a7f93836e367e\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"f9ca6a3fcbfd97a1\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"1f1658594e163bf8\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"cb8761b356671c32\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"9a8381a3384d2909\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"3cf31e3771081d84\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"22467cdd5b54b7ef\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"c565fcaeff479d4e\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"61426c9e85c0d5ab\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"502c7b8d87111b6a\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"c4f9ae693f559ac2\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"e3befa35c229ac8f\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"7e45ad807cba50dd\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"295b7b8954ce64c3\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"a80bef694227e125\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"f8f819a408241dcd\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"d52f422cfb32d8a2\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"1a367c40b284bfd3\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"d72e408e51cf4a58\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"3ce70766acb5b837\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"ae12f5a2314c4fa9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"8fa12ff9371d6664\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"532b8cfe9d7f42f7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"1d4bdb2d16233f6a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"5bbce45b47c2953b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"01b5a7a82cee94f5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"288d35e46d717e92\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"91f3cbbebe8f633d\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"4564a1a49b081b21\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"6460827da401871a\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"021764209ccd83a8\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"28e655733f19b65e\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"33933cf0dfbf5fd4\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"b4fc06412f8b6e64\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"aa80cdb0f5c181c5\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"127463a32552ad8e\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"09079e76d8ce23ab\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"1c673245d1037b9d\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"43fc2e7d7e128323\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"f9560e2588f5434f\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"2fd93abd6c12ade4\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"3d1e8e28d42316ac\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"1a63d80c4de55b1b\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"80588b1da72a28b9\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"efe5ddee72f57ed2\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"a8a92cb34d611a10\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"5b83d0b484b132b6\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"9db95b8f1371e83a\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"c527ec34ce7f836f\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"3aa82359fefd838c\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"a3be6bd05aa76ad8\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"854b1c5af374abe5\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"afa1e2b908e96293\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"f3f8beb51fa6a8cd\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"e22c2265079a86ff\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"f695dbb31a357b6a\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"7294106c08c3b9c4\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"8622e6f2ec917b72\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b7f0ade0bf1dd372\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"883c640f103a5d6c\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"a63ede238ef31ec5\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"2624c9a2459bec69\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"ac84c19ef1a0da71\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"6dae83d2cb3350c3\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"5478410a534fc881\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"50d86caaf8146004\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"a583bb056c1b5840\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"2b9855b6fa5cfb49\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"b8da1b425b58c9d4\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"061b653d8a86230f\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"244124d20f632cb2\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"9ae281622da5820a\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"1509eaf766413968\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"e0fa292475ccd2b8\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"5773747c56f9298b\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"97984a7d506baad8\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"464f021fd1bf6547\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"d4ecfa8112c78059\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"37a7fbe2b39bbe99\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"da56d2a205d2b23d\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"594389e55ada5897\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"81a8918d1395101d\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"f99e3e03faba27c1\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"17c4c987d5282376\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"0b12317e2eb2adcb\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"019297cbb07d948e\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"836fa03a16d0e20e\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"80c6527ed1503d50\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"fdb19640206f65e8\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"7c9db88b079cacd8\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"c400e01ebe9766ff\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"b27b0a18f3737da0\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"73be73d1af8f77d1\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"3e2cac3acdbc0e86\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"5f0d465d8a2a7cdf\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"92970f1a93f78408\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"db5c1893d2ee944c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"5f489c6ba0e97d78\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"f48d8697e3a496c6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"f1b12e7253aa4534\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"744cce80685832b5\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"54e15054fcc819fb\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"44428b46701ca4ac\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"239f61808025c386\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"60f57bec09163e2a\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"66b4be128d70f6b0\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"50f8de5135d6dae2\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"2a19488e0b2b7ef1\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"d9cc1be32219c77b\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"dddf0b992fb6e978\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"59dc9aaaebed77fa\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"24384033334374d1\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"6dbde9bf20b02eb8\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"7fc47bfadee71a01\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"01891efe6ee95256\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"7b6599030c0a5be5\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"652f82cee8c34b8d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"1bd7d7f375a8910d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"3139146c1974b0c6\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"6a131b707470f2bd\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"3f95b11855105a95\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"90e2f08b6bd8e4a7\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"b2da49b4a9767fc1\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"3cce7f1a20e3fbeb\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"638e3aeb653fd55e\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"7386dcc5af6ebac7\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"9c9d61fb3e4df398\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"7e3095d64f2703ac\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"59a94f0f2d740778\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"99fdba6aa6ce85a6\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"b7c76626735cac5b\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"f207008545160d94\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"b9de10e6b90c49b7\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"dcdc8a5e5da69dea\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"114a9dd9754821aa\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"8e729c25c2829376\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"00064f8310957b2c\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"1d26ee42ba9c0393\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"3141ece070475596\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"c492c9a9cd2fa9a2\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"f53c229a77227b5a\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"b85ba8e50ec1c60d\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"af5448f246673beb\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"e1ee1fba88e7f416\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"22db457b0ed65cf7\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"8d46835b0a17957f\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"10807f5061161476\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"4d48f9fe6f7b6681\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"968b1110bfed1e8b\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"6c03e5615ec3f340\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"439cca5326ad2c20\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"84507d742cc1bbda\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"522c8ac878e19367\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"30e66ed9cf711069\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"70def6e452fef766\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"f28735328e8ebce7\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"18267f90327c0731\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"03f98c2933ba2b06\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"2e96d29e858182f2\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"b96534293345ae88\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"fde8f73f141f155e\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"3ba54eff63d35573\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"52277e84d5d1fc10\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"250e7a5be4c9c8ec\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"a05f1c949c4b2064\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"e56fc34c37be3e9b\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"724fa83812e43180\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"a1b8c4d6997dc46d\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"bd5272681d77a3c1\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"664c3115fc4333bb\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"e1e158dbb6d23127\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"51441ff00084b185\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"f63824a574fd0108\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"8435916552274607\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"ce9c7e7e88fc9af5\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"b548dbd9eb7a2fc9\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"c2cb259fdcba571f\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"9c1f4e797c9c4ee1\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"e70a2aecdd1e160b\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"9e8d3a35400d7d75\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"4c78c979b17cdb25\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"813799420841b714\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"1055a7aad21af035\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"0c2822ccf1ce2e68\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"e1172a074cd46238\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"054cd69459fbb02c\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"586e46507abe2699\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"9974167ef54e67ba\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"1ca1e11edb864339\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"637481dc603b5027\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"9f5f74f279e9a2e5\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"bbb7aea7b463697d\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"bb16f0a300237c27\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"dd9d6966a4209405\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"1a1959ea08dcf5c8\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"db45e1306dd20e36\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"bc5a9b872d1a4de1\",\"/knowledge-medium/src/plugins/geo/index.js\":\"5597716fab2c49f2\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"a655b0d32141ff69\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"fe9190ab2d482f22\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"047bf01bf1d88bd8\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"fcaa996ee0b75536\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"2344438343c5abd6\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"8c6b9989ea13576c\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"ea5f3428762f33b8\",\"/knowledge-medium/src/plugins/geo/query.js\":\"066dedfac757d62d\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"e822aa8c614c4e2f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"4727c6af19b7790e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"271acb8a3cac1214\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"781e2f8cc3a79189\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"7d40e1d4470d299e\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"fcec90df44bde5ba\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"ee6876f3e45cb7a8\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"c2d8f81614fcbed7\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"5b7619e59afac0c2\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"31c94b50476bc613\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"55abd270932c8e3a\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"36eda517558c517c\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"0f9b526f3cd1cb3f\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"f7660105f1ba68dc\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"e2ddd252c638ea62\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"6aa0102ea64a13ea\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"ddeb582f73d86bd6\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"4ec17ca5032c1d6a\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"8be4a785fb6973ed\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"df818a42e2805293\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"982dc20cfa5886b6\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"37a98d20fa7dfb06\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"37f09e8dd4a25286\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"5418da309128d65b\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"be50b6c82f2dfce8\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"f345f16489d1d5ed\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"9f4d94cf05c08f94\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"9dd68220d195f694\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"35736e1fb588c150\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"6b42d831bcebd39e\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"274273ceed8be601\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"142b05fbc94cfcb7\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"614438c8806de8bc\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"cb92ea2326abda06\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"e70d80889ecaeb9a\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"8297615e189c6c3e\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"1626f894a89bbc04\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"02f5183dbea3fe65\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"e0b1a5b502266a65\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"612eb6fac9d66421\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"0d3ebc2597fbe46c\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"f8d59115d7db1f18\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"4be6f9a2484ffff1\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"86bf2432c28fc41e\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"a5925cea44dd54f9\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"ca7369063e3be6b9\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"d2ffd13b08eb2a33\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"df12a673c2e1970f\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"c6d2cf74fe2c6e73\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"f6451f53fb056963\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"c9f8808e9670e23c\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"3e068a9df2d5d164\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"0a72d1e2115473b5\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"fdc179b79d7f5a3f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"82d993075aacffa3\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"46c7b2b58d8e0deb\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"7d505245c461513a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"7cc5c515675217a0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"30350e169c6f1ffc\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"833d315984c34f46\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"d793b3231db4e026\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"26690f4f0e73f56e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"f2463af8fee53b92\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"e7a9af2815220da2\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"5cf2412d873261d1\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"c45e41d98841fb00\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"81e73a43250ec14d\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"c7423fdbd12306ce\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"633c6eca01048ed6\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"c5607bddfd648ac8\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"e90f5a0cc2d5031d\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"da3e8ed309b9d5bc\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"95c70c84daa36e25\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"73bc5cbeb9fbd1f2\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"820e2a8a0360ed59\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"e49435f985729c02\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"d23b34b3866b4753\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"f1be0909c1e8b310\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"1fa33ce794b74bcd\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"d9459211c1fc346d\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"3fc283316c67ab7b\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"0e69c579372f35b5\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"646b87613c4243b0\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"228085abed6cc430\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"7e36f66191bb4e6f\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"c8eef3e40605171f\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"3d2fb5e9d8e8e5ea\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"c32d36808a90c540\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"58dc63f1745fd65f\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"98eeab76ac5cae99\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"0f2957c55f5b22c2\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"4c17ceb8690a3059\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"bae23868006442f5\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"c027c01f827bac28\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"668542030b377da1\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"7e4d906c5675b14f\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"35ad2d4db9fe430a\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"4772b395db6a721b\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"dd79e99ed83dae70\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"71dfd522004add8d\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"7f636deea66a2c19\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"08a539c604750410\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"31279b41840d2aaa\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"58850e09ac409572\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"5573cad7973fdae1\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"79b7a6d9d5805181\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"53334d1e5123e7d8\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"5eb1ffc390230b58\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"9b3d572b4898075e\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"ac068d12ac0ede11\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"79db37669b6bbbd0\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"4a76b110ac646daf\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"d38a698e5fc4ac50\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"0c9360115ac56a20\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"d097231d3db2ffd1\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"7ee5bb1cd2033ed5\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"4acca6b656a59178\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"901b3a5852017f45\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"a66d9010c366643d\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"748340d24a7db2ba\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"05a328b9f5e88d8d\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"cd2295539491c63f\",\"/knowledge-medium/src/plugins/recents/index.js\":\"10f41dfc6faf1d38\",\"/knowledge-medium/src/plugins/recents/target.js\":\"63e3c09095daad6c\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"ef5dfaf6e98b11a8\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"4d6f5f62176081be\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"dff8f7d9fab128ff\",\"/knowledge-medium/src/plugins/references/index.js\":\"2d300c80feafdffe\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"1b22517fcad4947a\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"1376f09aefab3ddc\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"17e64ab376b182bf\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"b52a2c57184bcce1\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"3c039fc90c62f798\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"e59733be3c94dcc7\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"dcefae1102653a0f\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"b4ee6932c784ba0e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"15ef75dc1967ab1c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"db7f0799109262a0\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"de89b0927978109e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"029c956db0970b48\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"cf8d74a32505e8e3\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"dac5ecdd66e5a92b\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"5e0568d6fae08b99\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"450e257fdeb62215\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"c505efa573fdbf32\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"4bec568f9f2f1fd8\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"35b920661dcaa9d6\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"5d381f23933bd7e8\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"a1f8544d59c4f88e\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"64fdf59f03c30d70\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"d8e9db6245b2e5eb\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"45e11d337b98f015\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"9e0e74005569cfd5\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"27bbb4b66ad12f34\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"39957a2851e09ee4\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"0ba96a60e79109f6\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"9b0f1a071d60f669\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"fc026eef4607187e\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"d9a5f086c0a699cc\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"fb5ed2a4a490f4ce\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"88f943bc3e688336\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"15028b8483c14f26\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"0071bfca6b694721\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"b975343e58b14953\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"c5814239c89b7d58\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"e9415068a271ace2\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"7cf7b29900288542\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"c634a28ec9ab4b78\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"9705fb18408df754\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"7b42e99a1e0e7334\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"3ddc8a65922a734d\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"d75b040dc03bc0d8\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"271b55d9c5bbd0d3\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"925afd476da521b3\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"84bbe247e823cf57\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"1d6a756f431d7c71\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"69dae184ea1d701a\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"a34d2c6f71f31508\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"233144f48ac7adeb\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"e7a64181f1928e0e\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"336544074d0787d9\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"98b67c34979a7b99\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"24695091abf8b46e\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"b3a4885fedb6eedb\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"79ab065a9cd3d5b0\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"b9c418b1a48a4fd9\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"a0dd27bc090e9267\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"e3cad62eec20c26f\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"bdb326b4ffab5fe0\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"9a685aed5b7ca495\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"391d34fcbc5412b9\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"a1a4969fa47e067e\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"db6f4a79ef70c31c\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"e72d4603db1f7972\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"ce5d65f4ab0aa040\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"e4d0b8bb344b1a78\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"5c064cce0801a744\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"7c564345c26e31ae\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"f3d82c22985db3c4\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"5bbede862b27520a\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"7fb172a296e71a34\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"04f7765b64c4ef17\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"cfe616973ca61da8\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"30cc93cc35248d19\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"83e2e21e4b5da55e\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"0034def4fecb3b81\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"3db4c5e815eb2a9d\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"a9a6998051d17891\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"478221b31a551f56\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"90e8fc9703542238\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"fad53cb2f5ddb9dd\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"b2d3eea40a8eef26\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"ea2afc846cc4395e\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"1a4046fa99e5a2f4\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"7b915980da17983f\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"2e172ecb695cc534\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"cb4d8ff4b13e697f\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"67267a2834f367f3\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"aaaf4d7f95bc86fe\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"a800d3e08560d74f\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"0ff5bd30cd32cb66\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"d119a85cb7f582ec\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"4739bf8c4417d86b\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"70a9b4c4682d143b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"db87b0c0fc6f281a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"5fd9b7a09cfca743\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"945458e667a3c85c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"5ac6204fb5be91ad\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"cf61847c03a45967\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"31c3bd5c1870c004\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"18837b6e134296e3\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"f3f4ade702f0262a\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"56fc6d8d5501b8bb\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"50f64e9276629d69\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"f027c033abc7e150\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"2c5477855ff73da8\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"2d3f7a0e33bde5ae\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"12d215d8a790246f\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"a2eb4800d94389bc\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"904234c1b3b00139\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"a24bf19b7b676b8a\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"72576d00ef408482\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"1b203d8fed5eab99\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"7c82e9c9e45bbd2d\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"82304fda07d7b30c\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"31bde926433783a5\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"7db34b0037bc5c5f\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"469a1f0d4ca6c3fd\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"ed5918eae668fd06\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"d9b9474360110ea0\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"19fffa5cab2754e5\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"74b2ef2360a4a386\",\"/knowledge-medium/src/plugins/tables/index.js\":\"24d063d2a794f18f\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"6b62ef81c69b8bb3\",\"/knowledge-medium/src/plugins/tables/model.js\":\"a12afe2d818b8ced\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"3425d3141545f71e\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"abbb81ccaa3bb349\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"ed24ecb5ecc694a3\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"7582e0eed1e5541e\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"677fc2bd2eb7f744\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"617b04c578f2b56a\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"c8bd4f39b93056df\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"c8a26b9b3dc3221d\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"d7c7da5873758bd5\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"79df3d9e25351ed4\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"13a661c625f9c188\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"08c9c8a304a0fdc5\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"4cbec8939d26dbbe\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"e7a8741d30c9e38f\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"0429878f63b2aa1b\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"aab6e0667fc9c8f9\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"d5cef1c6d035b056\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"bdb40b13e3d8f31a\",\"/knowledge-medium/src/plugins/todo/index.js\":\"232c9ea969c85483\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"1ddc110a0afdd64f\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"590388c1c2f45ea8\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"8a658e97f0e126d7\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"83711da8c12343f9\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"82953fbf553b6793\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"28c382553b1500d5\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"ab74ac39ea61f7f9\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"a57abb5e73ba7554\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"ca850854dd969600\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"6f384ee0f4a6ec95\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"6140435e4e9abef4\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"a9ca0b0ce6884e1d\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"b55ab4f508eb4d2c\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"d61079a03c2319c3\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"0cc7d9323179019c\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"56d71c0f91645d45\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"27e9ce46c81216c6\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"f719804077ed8341\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"4016c59c745fb9fa\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"23828003d04d2302\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"284ce479cb054901\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"1afa77a531d0a478\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"1418e42da8475e32\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"b0120905390475c1\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"195f0e1faf051fee\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"eaee371114ffce86\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"9040d3ba4421cff8\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"02545d5ddeb2b376\",\"/knowledge-medium/src/registerServiceWorker.js\":\"75121423bbdaeba4\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"fe8851c4ab26a939\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"9ef0c4095d83ad85\",\"/knowledge-medium/src/services/authStorage.js\":\"e11d84ddfa83cdaf\",\"/knowledge-medium/src/services/powersync.js\":\"90269381aab614ac\",\"/knowledge-medium/src/services/supabase.js\":\"c0e316ca4fed503e\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"b553bace401ca1ff\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"57edc5b11924719f\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"b30ca962abf9dce9\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"3ac70a009f612a90\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"85403af4730ff48f\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"023e39884c20aff7\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"22026478ce0acec3\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"d4919c85c62164b1\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"298a21929f7c6a09\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"22c55d92e7000635\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"263b9390a016343c\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"3fd254aa7277ba39\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"01f0d0e3eeaab634\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"24ca5c9f24beebf0\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"eaa5a83572cf2339\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"179f0d196ca3f533\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"84fdef1304737606\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"5670e338789d69be\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"8ec9948e82265e68\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"cf5daa1a758a3b10\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"ba732c20f1177d1d\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"43a7abdd114ba910\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"1c88353c0e962a60\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"56ec8f0edfa83dd4\",\"/knowledge-medium/src/shortcuts/types.js\":\"97cdebe73148ce7e\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"14e1958be7de2c8c\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"7352b6aef6731e92\",\"/knowledge-medium/src/shortcuts/utils.js\":\"d0b515a50c950115\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"cf6767ed963e90f0\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"7f70c2653e53e63f\",\"/knowledge-medium/src/sync/byteTransform.js\":\"12f2f804c51fb040\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"9467883ba50cf1e0\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"cd2e30842f55c1d8\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"5ef9af492afc638a\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"fec8f9179372ea90\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"d30095e3e3b8d50a\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"26d948cec0e932b1\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"3949d7169a9c49bf\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"ec6521e77c573fdc\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"310ad7f8d23e5714\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"0c49af0c639c9e44\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"26cfceb8ab852f9c\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"093d60f9fd6b602c\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"49688d5b77330dc7\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"e78fdc8a0626e750\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"6858fd3f05d9c367\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"79b89aedea870661\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"d247a0a20c779478\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"01d1addb85d0ed3e\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"899b80d86db501db\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"a9d4a2ce09f380d5\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"5bb0829cd0773a5c\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"4d05c266ae3a270d\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"54f6dfe056028531\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"b965991f212d7c80\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"34438164e340a4a5\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"587725936c926ca1\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"7c19a92a94831697\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"34e59eae4c104357\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"b81bd61ad15e73e8\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"5cc072058bd8e7f3\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"1b33e92287c07152\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"98e17d55921134e9\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"ba5aa7b9d5a7e71b\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"3de4132c42021f96\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"635a96c53bf4642e\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"b16914992c6b72fb\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"4cde91c204e8c81b\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"ad9f9f70159735e2\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"75835246189d76a7\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"cccb07e8d98a5344\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"08f6f112d7762db4\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"bf6d2670170efb6a\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"9e37b1d46c498199\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"e5449a14168188a9\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"e6360cb2272b4f14\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"4f5aa01be923bcbd\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"a9f95e6c7cded32a\",\"/knowledge-medium/src/sync/transform.js\":\"ad2ce14cfe162c76\",\"/knowledge-medium/src/themeBootDefaults.js\":\"76d6ae0009fba7d8\",\"/knowledge-medium/src/types.js\":\"e93454e267a1e38d\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"6132baa2de48f88d\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"b212639b9efb1755\",\"/knowledge-medium/src/utils/array.js\":\"43ecf1566db43559\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"93ca68c3912d7ea5\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"728ba6ffd52b8971\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"95219a3312f24ec7\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"021a3cfdaf50ee59\",\"/knowledge-medium/src/utils/callbackSet.js\":\"ee6595f5cdf5e7b8\",\"/knowledge-medium/src/utils/clientId.js\":\"0209cf1cb3e0819a\",\"/knowledge-medium/src/utils/codemirror.js\":\"28cca380ed0366c6\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"3b72b67d93001b4c\",\"/knowledge-medium/src/utils/copy.js\":\"ee6c8f096ce21655\",\"/knowledge-medium/src/utils/crc32.js\":\"1256b298887aa8c9\",\"/knowledge-medium/src/utils/dailyPage.js\":\"c6cc5688d40aedcb\",\"/knowledge-medium/src/utils/dbForensics.js\":\"29e83244fa2d8c50\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"fddf9685324109d2\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"3474b82d68b6dd9c\",\"/knowledge-medium/src/utils/dialogs.js\":\"5e5447987b75dbdd\",\"/knowledge-medium/src/utils/dom.js\":\"b6a1d67c3f3a1663\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"2e9e5eaeff87bc51\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"5a074830f3004522\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"df77dd0ab8996ec8\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"05853a449689686d\",\"/knowledge-medium/src/utils/flipSlide.js\":\"5b6cac92caaaa190\",\"/knowledge-medium/src/utils/fnv1a.js\":\"c1ca10201dfdb295\",\"/knowledge-medium/src/utils/formatBytes.js\":\"40dfc4aad6556db0\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"195997f12a34ba25\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"4a69451a100c69b2\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"b5d03df3fa82f3cb\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"d673bd9be6621c9b\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"2fdd8fc1d1c50eb8\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"8524e1082d6e2ecb\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"7a8475d77f0620bd\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"77941a8f81797293\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"c70692339be0a65f\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"cc5a9318e72ea9e0\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"4e8044fc094eb372\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"1cd95efca324a081\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"2217897e4785efc2\",\"/knowledge-medium/src/utils/markdownParser.js\":\"3107bb7dacafb0c2\",\"/knowledge-medium/src/utils/memoize.js\":\"e6e0a403d40ffae2\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"678ac7afda97d304\",\"/knowledge-medium/src/utils/nameList.js\":\"20f6bc1dc35e3fb4\",\"/knowledge-medium/src/utils/navigation.js\":\"5c3a5f27b86f24ed\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"92f383f2c643a761\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"ac33f3cf612c1920\",\"/knowledge-medium/src/utils/panelClearance.js\":\"ee3e75344f5312d0\",\"/knowledge-medium/src/utils/panelHistory.js\":\"22bc4706573fb7ae\",\"/knowledge-medium/src/utils/panelLanes.js\":\"39b33afb6a7b322e\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"dd6ccd0775c38609\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"d9d1060693b9235c\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"e948f5427ff73b2d\",\"/knowledge-medium/src/utils/platform.js\":\"eee9911698351bf4\",\"/knowledge-medium/src/utils/pluralize.js\":\"85ef782ac77804c5\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"ae540b0e82916b6f\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"69c6f9657f445371\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"bf95d05ffc29f495\",\"/knowledge-medium/src/utils/react.js\":\"09815ef180353b22\",\"/knowledge-medium/src/utils/relativeDate.js\":\"e7e8b5b999fe6938\",\"/knowledge-medium/src/utils/relativeTime.js\":\"67345d7de1c82c51\",\"/knowledge-medium/src/utils/renderScope.js\":\"e51770b0e3021419\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"94532ba6a2d6bc9c\",\"/knowledge-medium/src/utils/routing.js\":\"dbdd86bc4bb5bad3\",\"/knowledge-medium/src/utils/safeMode.js\":\"f8d1d93d7b833946\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"692c3b4b27e0ad60\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"6487cbd021ebb40d\",\"/knowledge-medium/src/utils/selection.js\":\"0eec2ab304c4d553\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"5734a33dd4c95042\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"b74f9a4b198deb54\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"9d6bbc1dc74f4468\",\"/knowledge-medium/src/utils/state.js\":\"c97a6417d368dafb\",\"/knowledge-medium/src/utils/string.js\":\"f94654aabf3a9612\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"aa870ca9b0531e89\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"cdb450e0da927b02\",\"/knowledge-medium/src/utils/toast.js\":\"0b3c4ac5106e9a7a\",\"/knowledge-medium/src/utils/toggleStore.js\":\"136b54f35e1ff7ee\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"4c722406b21bc3f1\",\"/knowledge-medium/src/utils/userActivity.js\":\"fd30be5fb7f43ae5\",\"/knowledge-medium/src/utils/viewTransition.js\":\"b0fe2d09dbce0f30\",\"/knowledge-medium/src/utils/viewport.js\":\"6f2279ba9269de6a\",\"/knowledge-medium/src/utils/webLock.js\":\"64bf25782a95253c\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"2b98b4f311e0538e\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"189644642f44a367\",\"/knowledge-medium/src/utils/zipArchive.js\":\"3555214687f460d8\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"e966082d331cea55\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"4329c6775dbaadac\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"fdaf1eb74a9a8825\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"32ce53509f418903\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"3a8a933f13cd40fa\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"ac4bc2c10d4fc08d\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"42efd5675d96f9aa\",\"/knowledge-medium/src/vendor/react-dom.js\":\"e71753975ffdda31\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"3da4db71a46eede2\",\"/knowledge-medium/src/vendor/react.js\":\"43431e84b54f8604\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

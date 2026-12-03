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
		buildId: "b1ed2b4756b8-9e17a1bd",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"cbea24b1bf66cdaf\",\"/knowledge-medium/index.html\":\"cbea24b1bf66cdaf\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-TC2bkrFW.js\":\"1290bbea61a3dcd9\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"742afa39481df6e6\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-IVCh-VRe.js\":\"9ebfbaff44e5dcec\",\"/knowledge-medium/chunks/FacadeVFS-CbP4YVlU.js\":\"46fa1d400415a036\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Cddlj0aY.js\":\"626d50557cd62361\",\"/knowledge-medium/chunks/MemoryVFS-Bg-7G4Vj.js\":\"75c83b7e6b75f031\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-dQ_HKDPJ.js\":\"64972af218b444e4\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-C7kvJmmB.js\":\"854b5ab4bd1481d4\",\"/knowledge-medium/chunks/Preview-D1MFF9bV.js\":\"0dff566e7c9fa5ae\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-B1_CpMCM.js\":\"96b378edbc17b711\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-CGHbDL5D.js\":\"cb6685fc0326cc8c\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-Vz3wTfBk.js\":\"a7a844add4784600\",\"/knowledge-medium/chunks/freezeExtensionImports-BIL1O88C.js\":\"a633310f97149705\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-3udk9iRE.js\":\"74669377f8c35f3e\",\"/knowledge-medium/chunks/react-B2ffkxUP.js\":\"49c19ee62b40b6c8\",\"/knowledge-medium/chunks/react-BDTA41fx.js\":\"08fb3fe41bfa694a\",\"/knowledge-medium/chunks/react-BkLlQHi6.js\":\"368708c090364a84\",\"/knowledge-medium/chunks/react-BumZn7uW.js\":\"0f851a5100fc0dfe\",\"/knowledge-medium/chunks/react-CWedKXwL.js\":\"72e24ad82ad6d88c\",\"/knowledge-medium/chunks/react-DlwEU_FD.js\":\"a06164730d5d3731\",\"/knowledge-medium/chunks/react-cLFosplk.js\":\"c89823c528f0afef\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-ChZWYGaP.js\":\"7421dcbb32cd5282\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CSSiOvKm.js\":\"1cd44565e449a727\",\"/knowledge-medium/chunks/react-dom-server.edge.production-Xrds6hal.js\":\"5c9f0e22bc8018a9\",\"/knowledge-medium/chunks/server.browser-BYuTC4TA.js\":\"34e7c8276f579461\",\"/knowledge-medium/chunks/textarea-6OnDtLpv.js\":\"9f8176922185ff8a\",\"/knowledge-medium/chunks/ui-DdopZcN5.js\":\"54b90a9ce9f5b3c8\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"67459a8137112898\",\"/knowledge-medium/src/appUpdate.js\":\"af41a518b139c536\",\"/knowledge-medium/src/appVersion.js\":\"6ca27166b15ef72f\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"a9dc524f439d99f6\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"4e30e07610b40ee1\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"03769fd9cd5453ae\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"1c30b1344c8e4ddd\",\"/knowledge-medium/src/components/BlockComponent.js\":\"4536279eefe7dccd\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"193043f0205b6e7d\",\"/knowledge-medium/src/components/BlockEditor.js\":\"1249596339616779\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"6f086ec7a89bfb2c\",\"/knowledge-medium/src/components/BlockProperties.js\":\"bbf193b80902c131\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"806274cb74792d55\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"611e4823453aa8f4\",\"/knowledge-medium/src/components/DividerHandle.js\":\"dd2d729c60e2f318\",\"/knowledge-medium/src/components/DraftEditor.js\":\"38a416d5105b1b1d\",\"/knowledge-medium/src/components/GutterPill.js\":\"ab6f6e83c8e0d306\",\"/knowledge-medium/src/components/Header.js\":\"831f632ad4821036\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"abc17a74f98ba708\",\"/knowledge-medium/src/components/Login.js\":\"606d3f073ab9e4a4\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"e6e452a18f2d58ef\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"7319facd8025b374\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"126ee5b19bcd2260\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"132c5f928570eb66\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"a18d52b3f680fe07\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"0356e74d5888bb30\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"1be54b030cbd1fcc\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"84b236e7d06b3827\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"c09e890ad275c0b5\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"12972a70e95de2fc\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"7dd80a16771b518d\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"77629f2362a63cae\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"d1a536476e5da52c\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"57fa0c2778770797\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"f6a5b68b7bdf2620\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"c88223f1c909f0c2\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"fc7d52e0fa43859a\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"7e19056e4dafbd9d\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"36f833ea72f60a4c\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"e438888f251e92f7\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"3f0b0862bde56f2a\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"2c6896f011b35097\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"848012e9c27ee606\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"81b4625c3ac8ab4a\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"1bbabb51e3c5c0a7\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"1e41d6923fa2cfa4\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"a068b5588dc4c4f3\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"0b1d5f3c1147d926\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"2d7666ce4b98e5ce\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"234dc8870b298d83\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"ad59d322d0f327ab\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"f945e412d3f221d7\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"83b6264eedc529c4\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"c82cab0380f584c0\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"2765bcb2d156b131\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"a6ee6318cd6dcd6f\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"d4139f737a60b788\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"9693067b535f0fd7\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"a693975f071d6f01\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"935193108bd19add\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"29a358cc61d6b429\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"cd337822676839a5\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"b8844e85e050cc23\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"28398b7b19ba6b24\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"405a5d90041b40bb\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"5d5c6092dca410fa\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"3d5c68997b97bb68\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"9cdab0b4b5f0ddba\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"b22d207e719622c9\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"c0e38b7d365c0b94\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"24c8d0ab5cbc143c\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"cbfe2f759cc7655c\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"ffbb1557147cbb0f\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"86baac6fa9ac267d\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"e9b8de23583238ef\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"86f6789456b6820c\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"f47ac0a8e8e4f030\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"f02cb9ab21fd07f5\",\"/knowledge-medium/src/components/ui/button.js\":\"0a8e317a9ef63f34\",\"/knowledge-medium/src/components/ui/card.js\":\"6dd63f3957005d78\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"83e2ccfe77adef48\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"5cb8f4edcaac9a10\",\"/knowledge-medium/src/components/ui/command.js\":\"9f0b738a49051cd3\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"d8a038ea5843a520\",\"/knowledge-medium/src/components/ui/dialog.js\":\"575bde0b43280133\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"5a671457b5216ddf\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"6644b53dccc62cd1\",\"/knowledge-medium/src/components/ui/index.js\":\"74f812a25e2d5a7f\",\"/knowledge-medium/src/components/ui/input.js\":\"6776e6f46953a920\",\"/knowledge-medium/src/components/ui/kbd.js\":\"1ce9fae63e681740\",\"/knowledge-medium/src/components/ui/label.js\":\"178940594bd31bab\",\"/knowledge-medium/src/components/ui/textarea.js\":\"4024baf169f49561\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"27cb44dc8941284e\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"344c2f74a08b4a0d\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"0e2be8b97c6aa5f9\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"4b82746efb506b41\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"8edfd8c7fffe5ca1\",\"/knowledge-medium/src/components/util/error.js\":\"67496bccab9675a6\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"cd60cc2524db7b31\",\"/knowledge-medium/src/components/util/suspense.js\":\"0540eb1ac6910d89\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"445ad474d971ab76\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"3661f62241486c85\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"50adfedc2bf4cb54\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"8aba63166ee65a41\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"af01f01cbad186d2\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f71840ff58d696b5\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"3f0909c4fbb0fca3\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"625e861378b8e973\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"766561ba05d6c7d0\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"602f6121a033108c\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"4ac50ffbb55373af\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"4058fab04735374d\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"dbd3f8461cac4011\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"667805676674806d\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"e9ee6aacc25ec330\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"5f481a0a7e15f7fa\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"5f29051be8e37769\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"eb08e82b84c212e1\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"922678e4dc33d3a2\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"1d5b7b4a6060eb8c\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"0a06a4b690375cf1\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"40fca0cfe8ea3ef3\",\"/knowledge-medium/src/context/block.js\":\"d9507dc06e2033aa\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"1f09a3c90c7e47a8\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"4706a99dc4a61276\",\"/knowledge-medium/src/context/repo.js\":\"56a964592f02e38c\",\"/knowledge-medium/src/data/aliasClaim.js\":\"f9ad6162b423963e\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"57d37af9686ff399\",\"/knowledge-medium/src/data/api/blockData.js\":\"5d4d4403e8e30e9f\",\"/knowledge-medium/src/data/api/blockType.js\":\"f31e671fa50284e8\",\"/knowledge-medium/src/data/api/changeScope.js\":\"901b3daf518fd5d7\",\"/knowledge-medium/src/data/api/codecs.js\":\"108e09a28d92f8a5\",\"/knowledge-medium/src/data/api/derivedData.js\":\"37d8d3c8b00488cb\",\"/knowledge-medium/src/data/api/errors.js\":\"0b6b7c3044caa746\",\"/knowledge-medium/src/data/api/events.js\":\"a01f895054f75519\",\"/knowledge-medium/src/data/api/handle.js\":\"e2a43cd3bc89d0c9\",\"/knowledge-medium/src/data/api/index.js\":\"1c70fa2edf4b2cb9\",\"/knowledge-medium/src/data/api/mutator.js\":\"6186c46ca601d2c3\",\"/knowledge-medium/src/data/api/processor.js\":\"ad61ac358cfe483b\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"190c6703d458535a\",\"/knowledge-medium/src/data/api/query.js\":\"ce766ab6bee9c337\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"e06ed37667dbab63\",\"/knowledge-medium/src/data/api/schema.js\":\"e2a43cd3bc89d0c9\",\"/knowledge-medium/src/data/api/tx.js\":\"e2a43cd3bc89d0c9\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"210ba2ea2c4ea985\",\"/knowledge-medium/src/data/api/user.js\":\"a76d00d4bcef066a\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"f7dc7c1280be187b\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"9ee3a9a4e4262bbc\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"1ea9741b87fb08e7\",\"/knowledge-medium/src/data/block.js\":\"61bf896a3d4d3c5c\",\"/knowledge-medium/src/data/blockCache.js\":\"d722c109a91712d6\",\"/knowledge-medium/src/data/blockId.js\":\"a6981712396b8be4\",\"/knowledge-medium/src/data/blockLiveness.js\":\"c6f7c6dcdc7e32e0\",\"/knowledge-medium/src/data/blockMerge.js\":\"4860656ad65c98a5\",\"/knowledge-medium/src/data/blockSchema.js\":\"12ad21afc35ea616\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"26ae11aa16095766\",\"/knowledge-medium/src/data/blockTypes.js\":\"30f62abcbe49f871\",\"/knowledge-medium/src/data/childrenView.js\":\"c2198ebc8ba9d207\",\"/knowledge-medium/src/data/clientContext.js\":\"e007e25c03ec7e10\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"0692a204afff79b2\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"e5026e1c5e2286db\",\"/knowledge-medium/src/data/derivedIds.js\":\"1dcbc5a1f62680b6\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"960faf5b222a3cd5\",\"/knowledge-medium/src/data/facetBridge.js\":\"81e335ee9d0a6b05\",\"/knowledge-medium/src/data/facets.js\":\"c85cbda25cc6704a\",\"/knowledge-medium/src/data/globalState.js\":\"19537e254fd29c13\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"7a64bfed03ec3a7d\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"e9682c84a0cdb04e\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"88258e319bc712d9\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"12bacb25f33c9356\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"320962780409bb3b\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"92ef26f4a48f8593\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"ed4474c8355005bf\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"5695bf0e715136f6\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"eba04a7b4271fd12\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"072cf0c77de3c986\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"c323473baf8b18a9\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"7de73661ddcacd3e\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"22b746103c8339a3\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"e576713bbfe120b8\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"9b7792eec096521a\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"fae5011f0aefe9db\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"666e5b551dc4f763\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"54d55d381e9fccb8\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"cfbe44d498e9d636\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"2f00fea884cd8915\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"36d95cc8cbd8beca\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"93387ebe3051b710\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"75f9a4b94367c994\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"7f323cc4e653a5d6\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"19b964152ca6e3b9\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"8406de1b43d99ef9\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"0baaac63c11b002f\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"91e5de56d2ae6042\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"9e5981d718e65f80\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"7745457f4c8047bc\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"3de5ac64e0c7cbc1\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"2f4aff835ee0ef18\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"0faa77edcf4ad300\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"c5d37bd504836c03\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"d0cd16376e46880b\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"990b817772245bf5\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"26bcca1469cbad8b\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"2c4c91f60daab1a1\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"2049df22f7e5743b\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"72a9ec2907952bef\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"ac933f5b37c27138\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"4c0f842a24885dc3\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"8cf769bdfc09c978\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"d20367a27f5c9f92\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"a238780dd6b47052\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"28c6b26f13fc8f27\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"b1b80c41fc358d5f\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"6e641eb3203f8d60\",\"/knowledge-medium/src/data/invalidation.js\":\"54183bbdc076428b\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"17c052227d37a805\",\"/knowledge-medium/src/data/kernelPage.js\":\"f1242e66e8181d34\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"58b45df44b4d1078\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"81b22d4589bc41d7\",\"/knowledge-medium/src/data/localDbStorage.js\":\"18827ac924eff1c2\",\"/knowledge-medium/src/data/localDbVfs.js\":\"0c6e6b2103a295a1\",\"/knowledge-medium/src/data/localSchema.js\":\"ad20aef70975e05c\",\"/knowledge-medium/src/data/maintenance.js\":\"03be8132ba4f56df\",\"/knowledge-medium/src/data/mergeProperties.js\":\"f66bddd1e0ab6084\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"58e73313ab30b553\",\"/knowledge-medium/src/data/migrationsPage.js\":\"96cd4e5a1635b3d4\",\"/knowledge-medium/src/data/mutators.js\":\"3f1194166a77beae\",\"/knowledge-medium/src/data/orderKey.js\":\"0c47c6b4a9867f8d\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"06d16037d1ec4d29\",\"/knowledge-medium/src/data/outlineSurface.js\":\"ae3774fac63b52e4\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"c1ea9aef4f2c885b\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"5e3022525b34a59d\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"33cd0964409f7285\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"786525b23cb7177e\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"a450607295055df8\",\"/knowledge-medium/src/data/properties.js\":\"d97bdfd965cd2703\",\"/knowledge-medium/src/data/propertiesPage.js\":\"7058b7526df3a9df\",\"/knowledge-medium/src/data/propertyChildren.js\":\"b64620198676233e\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"30ff969c992f6da2\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"cec30b78646ec10e\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"2abae52082b03023\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"c6af899ed5ee9ac0\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"28389c22c50b216d\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"b4988756aca94026\",\"/knowledge-medium/src/data/propertySeeds.js\":\"3ece95f04251e1fb\",\"/knowledge-medium/src/data/recentsPage.js\":\"26b028644f9fc67b\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"f6d7078a055de126\",\"/knowledge-medium/src/data/referenceBlock.js\":\"30ab71d9cebba253\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"e378ccd1ed8e7902\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"c7fcdfc048d82ce2\",\"/knowledge-medium/src/data/repo.js\":\"28f8892363529bfd\",\"/knowledge-medium/src/data/repoProvider.js\":\"13422bf092f56953\",\"/knowledge-medium/src/data/rowProperty.js\":\"caf680ef6d36bf57\",\"/knowledge-medium/src/data/searchFilter.js\":\"72d4dbae57ed1e95\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"c87222aca3193d30\",\"/knowledge-medium/src/data/stateBlocks.js\":\"b41969a45b8e9665\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"cf68800274448d56\",\"/knowledge-medium/src/data/structuralInsert.js\":\"acad327b4a03e954\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"7215d31a232858a1\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"209c3a41b582a88c\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"758412a41f4e685b\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"7cee8533301e7acb\",\"/knowledge-medium/src/data/targets.js\":\"787169a071a0ad05\",\"/knowledge-medium/src/data/typeColors.js\":\"87abb2002214e26a\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"9db20faf5eba8638\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"16b2f52e3ecb8b0f\",\"/knowledge-medium/src/data/typeExtraction.js\":\"63108118485e451b\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"50d31a59b2596544\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"25f300186b9fc1d7\",\"/knowledge-medium/src/data/typeSeeds.js\":\"d06f0bedec79c284\",\"/knowledge-medium/src/data/typeTagger.js\":\"d286c097d4d3e0a5\",\"/knowledge-medium/src/data/typedRecords.js\":\"65237dec53bfbc82\",\"/knowledge-medium/src/data/typesPage.js\":\"5cad8c0628ed1ced\",\"/knowledge-medium/src/data/userPrefs.js\":\"3751d93738ae63ec\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f82776476f44da87\",\"/knowledge-medium/src/data/userTypesService.js\":\"4a8ad359faad45f9\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"e9e42c23e678cbb0\",\"/knowledge-medium/src/data/visibleChildren.js\":\"854187b0c3d15fdc\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"d5aca6631965a40c\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"4fc9bda7c5f1c367\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"2e640618b17f51f6\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"e0190bc483c4f699\",\"/knowledge-medium/src/data/workspaces.js\":\"5f8723e87a51d0fe\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"06cc8eadc482a2b7\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"348f84d9113868a5\",\"/knowledge-medium/src/editor/atTrigger.js\":\"2e088a8b9ef0ab2e\",\"/knowledge-medium/src/editor/autocomplete.js\":\"a862d1fe45a814f6\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"cb55be1793640b7b\",\"/knowledge-medium/src/editor/contentFlush.js\":\"ecf240c09b696711\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"af4f19532b3217a8\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"f1398f628707790f\",\"/knowledge-medium/src/editor/insertImage.js\":\"11f8aec7e4a8aefa\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"665b207b2f871ecb\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"0f4f9cf898a99671\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"c1ac2e38d0680242\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"9458f7951d4a7b00\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"afa469e248787dcb\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"090ad05984aca6cf\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"bf777bd00554661e\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"9ffbbd65a3891180\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"2013ecc1a5b05006\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"f690d3b8bcd10020\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"478899b9237d4e20\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"2935cf623c9de967\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"1b3184b5767996c3\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"b20213bdcaa10d1c\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"a755db1ef9dbbc23\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"43b26effc140e455\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"505406393b3622b7\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"919971446e77bedb\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"23e3a1ada239b483\",\"/knowledge-medium/src/extensions/core.js\":\"263aa870549ba714\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"97cf9d9fc03c5a78\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"70354f60e1161188\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"6fec08603887f008\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"ad2311dac50fd70c\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"970c0d140b6a2c2b\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"c15ca8ec8d630c5d\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"6a772b13cc6bb288\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"e3f57a7356f66183\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"d66bd514060967f8\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"9fd04bcaf1f11861\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"e66a4443db229d08\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"037dc8fa92761759\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"cee94dc0cce75f72\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"2fb3acbd3d91d8ec\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"cefe664abbf9f0e9\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"8b5ac42b4346b19b\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"d9319e2fefc85417\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"4d66824217fa21f5\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"d5cc8581d00dce73\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"0e3b46267e5a54d9\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"88f9d327d78bb86a\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"455763e1df0e830e\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"47eff822961dfcd9\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"6712a5f94d4463db\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"09491d53162338ab\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"a691272cf0e5802a\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"2c9bcbaca6af41fe\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"6e0be09cd5266726\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"95936ce1b982891d\",\"/knowledge-medium/src/facets/facet.js\":\"5406069b9ef64093\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"de253345894724c0\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"beefe0c9fa488e4f\",\"/knowledge-medium/src/facets/togglable.js\":\"a6f905d46b9ace31\",\"/knowledge-medium/src/facets/variantFacet.js\":\"7a02596b85d916b2\",\"/knowledge-medium/src/facets/verbFacet.js\":\"f2dd9949e2b9d7bc\",\"/knowledge-medium/src/hooks/block.js\":\"c2c9042e8da8cc87\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"35a089fdff42331a\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"3bdceeb91682ea69\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"1580195d8f6c4cb2\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"d258ee7ca548167e\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"cbf506fa3320b04e\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"b2651920c6044d37\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"1016aa3edc927687\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"694742b7d80d4754\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"743189a9401a7744\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"efdef69e0da61d9d\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"71fad647cd063454\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"c0ed99009d3924f3\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"7ff4fc6641c9abf0\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"f22d3c7f16e879f6\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"274a2cc9cd8aaa1c\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"268ed78b98ed6686\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"4dec1139fe5a7b10\",\"/knowledge-medium/src/lib/utils.js\":\"886b16988d8495b2\",\"/knowledge-medium/src/main.js\":\"8c18628d3c6e3380\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"f1c4b68c6b4117e4\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"c7f53cb5d2ddfc8c\",\"/knowledge-medium/src/markdown/context.js\":\"f640eeaf1941d6e6\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"cb62e6a6d6a2b224\",\"/knowledge-medium/src/markdown/extensions.js\":\"fba674d3d02193c2\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"ce2efbec4d7f3f18\",\"/knowledge-medium/src/minimal-editor.js\":\"9374569312eae275\",\"/knowledge-medium/src/paste/armedCut.js\":\"0875fb2d295b376f\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"50549ed1244aa7ec\",\"/knowledge-medium/src/paste/clipboard.js\":\"bb834b9061357d51\",\"/knowledge-medium/src/paste/decision.js\":\"d23eecaf90bf59d1\",\"/knowledge-medium/src/paste/operations.js\":\"8639f56d80fc15c5\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"bea6193239f0119b\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"81d6c90af10c3ceb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"159133746ce1b03d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"3e2ed052794c3378\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"7e71935dbc3cd288\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"2217b22e584b7d52\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"d2f7eab9f6a6b4cb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"d42e42c4c065ce26\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"f739585fcdcff614\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"f911bf32469bf2ea\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"de07985410c80197\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"a89e570ab9158cd8\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"0c944be9a7dcc090\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"ebbbe9059d8511e0\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"84767af2c60acdfa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"a4d28ed8edf2a017\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"fa93ee93d6ad7a29\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"9a86d05986aad0bb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"05cd49f7b1e3b43f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"4e3b190c89e3016e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"a2e5e7d74b452613\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"1d153b3687cac67b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"1d675231033989e7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"cd8ebdf1a9e0ab87\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"d897f8071629125e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"ab4c20e28a093907\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ed63c386f7b4b030\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"5360374c64d4f885\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"cbfe832b606eeaac\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"eb53949a03bcffbc\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"a16ecb5bb774115a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"883d473425f4aeb2\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"dae003f5169410eb\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"1f063f1d68b41adc\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"03895b273a85f350\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"f66a22589b20e351\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"18ae93b4cdb4d49c\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"db8c862825ca30a8\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"61a45cdec725e6d3\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"b6833989b941df99\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"0c3729b36c90039e\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"bf317b0ec60903a1\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"3f2f73615c5ebd32\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"cda331e7cb363e95\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"539c94d4981e6519\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"78d09b9b374dfc8e\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"4b3ecb9e7f94a4fb\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"8695b8fa5690e6ec\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"3bdc2c63ed47cc60\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"7b258a524374377b\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"0297828beafeb5db\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"3b4642a47754e09f\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"eca19e6786810328\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"30d7a268cc7b512d\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"46004b5d0c09eb51\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"dcd6d41334afe282\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"df1fe930f4d74292\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"a113bcd44fdfd8cf\",\"/knowledge-medium/src/plugins/alias/index.js\":\"88f5f6541c47dcfd\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"cade71abf5998014\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"d9063ac706ba1973\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"7e74ada8cf21ec12\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"cac052e6a9a9e22d\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"d7661670eccbf3af\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"c9c0d51f49195de6\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"e8c2a5b13192e70b\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"bc03481b5cc77abb\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"c51c6d638b5460c9\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"83831e29234f0df6\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"a663db12f583874b\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"b5e86c714d5461e9\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"5badffecaebb09e2\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"79c06e3960cc3bc1\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"3af8e6ae2fb14e1f\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"49c674b05b6578cd\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"038bbf2a0952ae73\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"daa9a9435e8bf64e\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"cdc42012d09bbf7b\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"93c30db0fe472b15\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"9ef6397c2745ba8a\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"fd3ee7e8a3ea49e9\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"77b13f008f33b3c8\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"9ba647bba376f240\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"7fb462b5d7614b80\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"372f07e05cde5b96\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"4ab26f9458544758\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"0e38627fe5169414\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"5ac208ceb2e73c41\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"79fea88b9daa9b34\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"2fa3d62c30fe6c5a\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"8397069ef77dbc8c\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"a124c7dd67015882\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"f103dce3dd809b5e\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"3312a99df3a99c89\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"0a6a17d778e48717\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"81870829a1c67753\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"4d753053c20ee9ee\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"5d9bdec7e076c805\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"fe20eda9cf3bf8ba\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"02dbeb6a8766f0ea\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"a8d771697d478b68\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"73fd29201304777d\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"c96c0d7fe23d387e\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"c81782cb564c951a\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"3411890a8c3d519b\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"ecba0c2a0dfb8e8f\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"0fa864193b1dba09\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"7366455437e10bab\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"f8f21dd8f0bbad44\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"0c8f407c6808dc17\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"d03d6b7020cc4531\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"6e56ec3117b0df72\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"7e4eea1de668bd89\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"f34a43f81d8801f9\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"ce057a84add867e3\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"81bb2f9e58527729\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"0942aba76bb24872\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"35305104e3c2aec4\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"55478b85bc1e9beb\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"cb36d586fcf41c64\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"ec7740141e4a0ea0\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"c442829a0a7d9565\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"17fcfdb421ca62c5\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"21ab5f07ed31e74f\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"74ca1d2127df2db2\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"c6040fa2b581c515\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"04fc646255bd9965\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"271aa3d64287b73b\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"880bfe69bbb0861c\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"774dcc72d07e875d\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"1d9c63c36fcde68f\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"ca3c5f667387c7c1\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"67dafe2fb3df8e7a\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"f6af5a76cb32558d\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"45e9a24b411a3249\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"b7735b24ec977128\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"189d23935f234ac0\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"2c168ea93d08d61c\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"05e48cae7f422466\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"4ce57dc4d21a5fd5\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"04a09b24f8a6ef49\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"9c8e3aaeb4fdcb48\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"cadc8887c6d7c1ab\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"ba6202a568e4a66a\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"fddc9e8164d5c10d\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"73dd41bde95550e4\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"65e361272637685f\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"c76b612fcb57dbbe\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"7ddd206025932c12\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"960f064aa674b20b\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f5a4d7926730af38\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"66d7e72c50058f2f\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"44020e6616678784\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"3dd6ddf14a4bef0e\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"a1bea2aa7135e36d\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"a39614fca20a4029\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"6e06fb3de77be6dc\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"90f9ce7bc07faee4\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"da1209ba103c660d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"129b7558e3688003\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"21dcb7524eefaa75\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"8015ca5dcc69101a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"a2e8a696dfb9856c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"9f42702e850dce29\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"925672ddc992bf06\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"dde246aff3eeca07\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"639350944874b261\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"15f86ec2507f02cf\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"8e7cb26c231e5609\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"a9288b18e0094920\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"e454e24a6af28dba\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"c7561cdd20e6ee03\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"fff0e0386c9b6c3b\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"47e50decb00444c8\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"4cd942c9101b96a1\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"168dd16b1c04df39\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"3bffbca03c161ba0\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"73c25faa2f6ea6b8\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"afb72694d501032a\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"ce98aa8e52e27739\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"790c1279c0ed5687\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"182c3e79f85b6337\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"c851fe4940808ad0\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"d92fb5ff9dc946d3\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"bf3500b8051380c3\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"e4f0754a588c6be1\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"f5a301023efc9b1a\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"fe747c412a379116\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"db4b0947abb41352\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"f770eb0a96e8bfa1\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"24196cdc33d407e9\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"6a78c4b8be05a5ec\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"b62f83fe9d480a25\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"e8e07cee1a966cd1\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"f32ec9df25158057\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"6f422f7315ca3dcc\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"edc2de7b0fd52501\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"430428efd59118e0\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"97162219e6c61818\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"06a21eadd9803517\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"18df944c70defecd\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"c631eb1269e81e97\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"ef08aa718e3561e4\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"58ce89a7fcc2fcf6\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"b4d018d6c2d8a628\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"0aee3943a4257a1f\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"2b5b9e194a6b3100\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"243edba07f9e1033\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"e1f2a7b4d1d6db69\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"dc110d24b5ac9a08\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"f7b6a79e8c3e689d\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"13377dd588ce86c2\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"6e670d73ff70fc6c\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"a2879fedc676f2bd\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"006fa82199e1649c\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"b9da4e28979f080a\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"302f3cb69f3e150d\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"a746bf82d457f1f0\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"a70822475526c102\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"acd6df633623bbf3\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"bc2ee0f7e982d207\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"f858a25d85e3b077\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"c29b7af6247a8147\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"2b95b557e3ba75f6\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"1d8019ece00b7cd5\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"692c8cd3dd6a83d5\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"c7dc2ba28652b0d8\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"4114ea20b920a706\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"6599413e2be6e554\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"d7f34beb7972b402\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"e1ec693c0e46d7a8\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"805faa96a386a742\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"0da7ad42263294de\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"504b7d1a8f32d909\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"54ddb38d80012156\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"0e71a3439b9b24e4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"7263eca732477b4f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"e92b13b6ea830199\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"bd24696eaf13e0cf\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"bb55101fd7f7fab0\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"7c26382d5e28dfbd\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"1d6506c4f39f8a50\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"65420dbbe927db80\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"fb40d79b8bf787f8\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"e8cbc76e66b6bf5f\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"e37bf3f3cba97d4e\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"757431c26db0b4d3\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"9d27057d961ae2d6\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"902a9422af271652\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"a51626327b9b62fa\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"b1e006819dc4042f\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"59d9d7cdb56b225a\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"bc49b3cf09659273\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"b02dfc99e43de95f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"e419d6d34555a42f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b4cfd7557c4465ad\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ec5ae95071e4d3d6\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"0aded49ce9a192ef\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"0e7be5e7e17a19be\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"33b06ec6c991d3f3\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"cc8beb813ccfb716\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"523b32280c6042e8\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"53a227b9c82c60aa\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"20c320f761ae8d41\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"56e5ba4b7d108ac9\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"1ffacb41f2b777e8\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"5ed0009b26da3e88\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"b1c37ffffb8a7132\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"e921e605ebede5d9\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"65bbbdd6b69e69b6\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"a8cd2b80a9625543\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"478723aee30876ba\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"5a222aaeb785d6f0\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"a79e77ac9cd5b9ec\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"98705552aca017ee\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"045860c44f3a9108\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"b0867d1a12a47575\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"586d059193a231c9\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"a030b2552413cf72\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"68f938a3a95242b0\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"5f3342b2da6470e9\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"1ac52574492151a8\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"0cc33cc70bdc1611\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"f7ad8b4840ba52a6\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"baf943d6762cf05b\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"2125ec24335f7881\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"8d4403dfa4ad5b5b\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"949ae91682d19eb8\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"48fa0a13a0137491\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"25b7c7d2e6a02050\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"b58572fc7edbe320\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"5ed2d5b62b3f326a\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"d6dec382ff50e54a\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"9aea461479bcd105\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"54a586da412ab017\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"570e676aad9e77dd\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"5ad5f19ffee65582\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"e3cd880f836d239f\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"df3360fde026cea9\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"88edf4a4ed64b6ba\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"6ead6fdb9a1d0066\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"b5a058febb6404ae\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"16925dbcc6e790db\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"5c69c7d54ce8b6af\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"4e6d8c8e673c717f\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"aeb2f5bb78b6e317\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"c9329ed0beff23b6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"9d6adf2dc09bb2f9\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"0672a91a663b3443\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"2bce97436bcd6556\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"ee78c1f6ef1e22b2\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"5decd86564258887\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"012663168d128ff2\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"c0b094b2ef8353ab\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"2c09d2e3c19c0de1\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"2d261ac47668645d\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"fe9ae2d73678e36b\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"7b2ec9c87aa6fdae\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"3e43d44f32d3f6a4\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"9bf2811c7a8f98e7\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"844e605696b8fac7\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"4295644a09712157\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"e8c3f10f6b48997b\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"c2e8c552fca8586d\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"e59ddf998b5f3b72\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"fbab5c9668ffd6a8\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"86068e148758b892\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"c35cc44eac508e3a\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"9c3e22962bb65f59\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"30146c54215226b2\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"5ab971fc753d3ca1\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"54e0a88eaec9789a\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"839a7cf579a9dda1\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"8d6b7e1cf4b7a0e7\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"b886787270d4e8bd\",\"/knowledge-medium/src/plugins/geo/index.js\":\"179c4e0344a59a8d\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"119f3804e90305a2\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"573307bef68cd98c\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"4d9e79d4711b1076\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"801a1e8744618eb5\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"d1f67725742ddd8f\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"ed66767cb1b5a78e\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"98b3b94da0cf889e\",\"/knowledge-medium/src/plugins/geo/query.js\":\"6eb16f14651c16a5\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"8c3d29f4564735eb\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"11c306381cfa72be\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"91e1a630e4251382\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"563b1de9a7043aa9\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"a1b5af622da96918\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"5aa8ea4fae4bfea2\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"b0fc3c9958109023\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"f5ad33d3762e834f\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"ab1c6c684c8a5533\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"fbd16a42de0e47d6\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"ab49657746b01a11\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"257e44e0432d9833\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b861823b4d68f95a\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"e145b254060ee814\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"2ce29b95d4de475f\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"27ccf62ee9d6af57\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"a1159444955d0d23\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"e5d486db14ce25c6\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"85f71d45f8cc8203\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"875b09dbc99b6ce8\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"7833eec258354984\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"13c1a39a778d4045\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"bc325804b1edd06f\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"ab79141578879f5a\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"7f9eaa0627600117\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"616790f869fa883f\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"92f739b6fa54c6a6\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"a8eb64aebab53fb6\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"f77f7e020fd8b315\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"2405f9557e2e6d21\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"cea0ec7acea7be5e\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"413281790c2fd0f9\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"3d8cbcff76a540da\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"fe6f49d24de7663c\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"42c13f81e70267d2\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"32cefdad4ab9f9ec\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"03f0d925a649b697\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"c93791cfcd813bfd\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"bbe62ad9aa192874\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"5ce39d3dd3fc6383\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"29e1df0bd532e0c3\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"926f8318aead3d49\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"972e2ee63b568dab\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"a703a7790d4762a3\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"0139c33b2ba33dd9\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"a8f59e0fa2eafd93\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"d6e595dfbe0805b6\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"014212144893918a\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"412c3f13205e9b1f\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"eef0af32f1b3aa8f\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"d92b4503ca70db3f\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"3727e953e97304a0\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"72ca4159fb810cb6\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"eda5f8ebeba87711\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"8d19828455cc7fb0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"4d7ed0d85b5238e2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"c094cb0d024abfe1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"833383a25f28761f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"a3ebc2e1eae3d3b9\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"5f7edd8afe65f6a6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"748c0b448d8d4bc6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d7b1bd1da57b121e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"4302c74d88ebd1e0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"095b41065054bc83\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"edc108983c374ac8\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"5e6aad0f04b60d5b\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"10d8b995367697f5\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"a56cfe5da36f9db0\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"e27ef8447b8ddb4f\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"e2e9ed104bda7339\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"16b9e2fe4e0422c1\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"b35bbab0fdcd8e7a\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"8f0164d73a276854\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"9a322f967d31c9b6\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"45f024e35706679c\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"a623e6cdd16976ca\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"753c32a5f7ada662\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"63bf47feb18986c2\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"8828c86e99c2acf7\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"e6bdd4090a06f130\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b0c3f6cce56034aa\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"b3b13de57df693cc\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"bd4c1086167c8aa1\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"3adcc0dbee9c0763\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"5d130c346c5b5430\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"3072f71fde66840f\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"20c75e2d380ea397\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"ad6d5f1a6aa9c319\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"970e1fb8d6381919\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"f08c41bf85abf4a2\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"c8a292d733db858c\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"6cd06824cc5687ba\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"5b1dbf993472b42a\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"bb7968a46cdafe16\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"e961c2a7e837e987\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"d50eb80d006adecb\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"9f461ad6af81dcdd\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"0c828f4bf25becad\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"cfa724fa3240a16f\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"9a77975e64ecd70c\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"2629706609380d2d\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"69241f986f914cf5\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"b3914091fcff1ad3\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"ba26a7d86c95638a\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"526e4b67ec7e9c7b\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"bb5918857aea2fd8\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"966254dabe3d731d\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"838dd1e9d8ffcc93\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"3e4d40730b90dfcf\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"f966ad5403f7f192\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"ba0f89aac20170d4\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"ccb17326b887ae88\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"3669b9ed09632e50\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"966ec3fa08c0cc03\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"a1f277b62424b1b6\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"f2d777dae94129e1\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"fd4f7c4e65ee3c70\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"2e8e421292f8b24b\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"db8fec6bec56714c\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"7ead1e27998ae131\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"b64e8098ca3837e9\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"65bcdc0acde5f19e\",\"/knowledge-medium/src/plugins/recents/index.js\":\"d4368f52b2329fc1\",\"/knowledge-medium/src/plugins/recents/target.js\":\"3d26e139fce8d571\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"100394d61e5ecb62\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"74bc13d07dc21164\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"3269c5cee8136e4d\",\"/knowledge-medium/src/plugins/references/index.js\":\"d78d6f26fb4f17dc\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"aa1055a5ec2f5a8c\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"258ca20a8e439f8a\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"70f808157a0f6755\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"283f83810272ccf8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c228e112a08ef77c\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"2e1d15fb5b3e5bfe\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"93b9900ae7052ea7\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"6ee04c2f9757c5d4\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"9aa42cc40e5fe51b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"cfbbca9fb757c00b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"8ed234e7a5bdbec3\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"2c8b5f3f60405406\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"c06ee677ee9709ce\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"27379be68d19cbdd\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"ee7946ae930350cb\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"0b37c7472949a732\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"aa8b996a75c18a50\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"764bb21e259bba2e\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"11d9f4149272d7e9\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"5ddfa6959dba1779\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"8b14bb827bd13196\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"260d930da8c5fb39\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"a44b4e79898ad503\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"2278a3e00dded4d0\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"4c8767196edef68f\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"0b84b0715ec35096\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"1092660285443bb7\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"b9dec01adc2b562d\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"2e4805b55ac2e565\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"5add8941e553ee7b\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"12d9423cb17d7e92\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"a4c50764bd4cbdd0\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"e463c8c5b62bac26\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"71aace27caec48b2\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"ef72427f80682cca\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"f914c6de9fcdb8f1\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"c3aeccc1f826fad4\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"25bac8d4f8c1cb00\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"1747693964342023\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"e44bd52df5005100\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"db60617c6026ce4f\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"9b0e6eb1559e36a3\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"79daa8c40804df65\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"069097fe8856018c\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"f5483438fc149a55\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"fb8ea628c43ea915\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"a80a301ca065cb95\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"37f5b6abdadca7c7\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"617e1cb60cf9d509\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"8180b593b455fd06\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"fbe2884e36b52dab\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"982aec63e08444fd\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"f5becb6b496f0c7b\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"b94c341cd7fe0353\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"7d1949002a2417dd\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"f5812f05a1969a1b\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"262fce4bd97574a4\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"09513608ae795ef0\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"1bb4b35733322482\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"d9196b649eef6f52\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"563d692fe00005b2\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"ba46887782df2e23\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"21609d13ce70e396\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"c16ebfc1ab3c724d\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"030a1a10f5f7f272\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"bf02e1e1e0648cf6\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"b24e319cc5d8ef15\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"1f5326610fb6ed0f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"a9c9abe37afc4b50\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"7f8381c4ead21cc6\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"ede85768011831b0\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"7baafb2f60f547e4\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"5286259686126178\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4fe5154f0b94a504\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"57541b7c6be0cd45\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"75eac62e55765918\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"e7c1840c74d3e96f\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"107cfa5cb7db551e\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"2b7ff35164137a1a\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"d395a411d1ad2b41\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"222bc9bced01e44a\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"6e28f01e1ce1afc6\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"7a7807d260dd549c\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"9f09025692a1bfe7\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"84df552799425726\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"6c7f3aa8162cdaa2\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"efaaffdaa3da5889\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"1fddc133a508b27a\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"089132973b7e1983\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"def0cae2497c267a\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"09f15fe7f807c215\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"c99d3709ec8b8603\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"359ee3a90daf11a8\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"267456ba46676a4c\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"40e6ce42dd1d1f6a\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"0a6dd7892f351aba\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"b31c92a3ae8ec219\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"dc1fde73f85bdd15\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"3b53e7702fab3552\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"d05274148d394f17\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"27af5de33addbb0b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"ee1d5d5b8ad341a8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"f99441aec543fbfd\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"f2ec572e2806be14\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"d17c9482b6a3a86a\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"44196d4213b6f06c\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"18051c817e6da142\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"76c5a94fe151b021\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"e87714b929e69694\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"f33f2b300e071526\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"17a4eef9a74ac612\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"f0a429f8f14c43e5\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"ccc149bbbb50a153\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"d7056c78c2da86f8\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"b6adce94fbb765fd\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"6d6ccdf07471a38a\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"04acf11607a2cbb6\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"279f317d53786205\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"1b63f1d5abea9110\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"f75b5674d9a333d3\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"8495d7c68580aff3\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"f825c9f1a0d3d59e\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"1b31946c3f4a6163\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"3a062cd85928dff2\",\"/knowledge-medium/src/plugins/tables/index.js\":\"9aca957fbb50ed6e\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"ef8fc86bce5a1d53\",\"/knowledge-medium/src/plugins/tables/model.js\":\"b25473246f2afafc\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"0364b145e86cf000\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"51bedb46bdf6665e\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"2552ed4c0ef591b0\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"a7b6337906f60555\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"60621c885048d149\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"10686a02228210f1\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"e7117b8ef17cdc49\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"2ef9e3180af70a82\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"5bd832a6e2dc124c\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"ee239f6920979877\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"7793f670b2c6310f\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"24e4c28a6973b0dd\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"dfb2427c14c54d51\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"4fe9e970801ba6a3\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"4558db26fdc37c7a\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"0d6c551fcb16d84c\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"0dc67349b289d093\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"63765a1fb9feb543\",\"/knowledge-medium/src/plugins/todo/index.js\":\"516e6c2da3e34212\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"a912c7fbebe5592e\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"fecad3b1fd4556cb\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"63815faec9edcdc6\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"424f994df2aee1a3\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"f1514203c5dc3e49\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"e91fa52d6cfe3260\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"1c03ecc35f0c3d64\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"cfbd5eb874be262d\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"d9a0a8d017c3551d\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"4a39f214c3a7f9a2\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"0c476cdd27fba2f8\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"62a430b9e80cdb84\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"f21997f243dc4c54\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"08fc7cd1c24c23b7\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"4d573ae581b72184\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"2c441703e762f1c0\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"88840ae22f4d1838\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"5273db74e56df125\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"194b93c4839773d1\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"5f2758874d22d39a\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"f5d0d5660abc3c48\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"49808052afb8ac23\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"26b5a8219b440b0a\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"6fd8c74075ef5880\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"c54a44b7a8f444aa\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"4a697c62413ce621\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"48c7ba73e0ed6138\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"ca98abde2a573ac4\",\"/knowledge-medium/src/registerServiceWorker.js\":\"8361b448ddee37e6\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"9c236be6e14b9d60\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"d24c2b3b20d97e5f\",\"/knowledge-medium/src/services/authStorage.js\":\"8a7de57f7fa3d17f\",\"/knowledge-medium/src/services/powersync.js\":\"f051b4ec14885d74\",\"/knowledge-medium/src/services/supabase.js\":\"92c92c1fa6a66921\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"9423d8b9c077ad2c\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"9da5c5d5b7c032c6\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"81359e88d1d363c5\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"8471065fb1746457\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"16e8b4563a8b6abc\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"8a457c01cc0ba30d\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"1ffa2760b5ae5296\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"e1555a4c75eb044e\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"3e780d5b33eaf89a\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"33faf5cd143ab908\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"a842bcd3755e8fc6\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"3d94b26478ac6cca\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"e8c2835eaa83af32\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"9ff49808d5c48ea0\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"d346b0f116f178cd\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"29135b38d8ce5ac4\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"b56c32a30990924a\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"7ac2e0ded3c4ab35\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"9378cc71453984d5\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"d3d6f9dab7361e4f\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"28d73020a0fe49a4\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"173cc7b50565569d\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"fe57069aaf817052\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"233489e6051ac555\",\"/knowledge-medium/src/shortcuts/types.js\":\"3e59fe0257707e9b\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"bc90550164fa2021\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"55382cd980b98606\",\"/knowledge-medium/src/shortcuts/utils.js\":\"1bd729294d98efb5\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"739c346ddb38446d\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"ba80a3d0f12a99ae\",\"/knowledge-medium/src/sync/byteTransform.js\":\"159c8afde1d947d2\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"0226a6284959172b\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"954019c3e28f9afb\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"5c1f6019e7d306d2\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"0b37d762083126b5\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"105f6f7d2f92c21d\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"6ade974a8692e1d5\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"c3e0b1cf41b71348\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"d2cfa9f88e631eaa\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"3dced1b2802817d8\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"ddd4fcaf8afbf066\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"17c88b3b52744968\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"89b57f7f0b4c15b1\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"aa3e8ea1a5aecf13\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"2458cdf54c06c529\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"445cff2ba5fc4f12\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"addf2555da66eb6d\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"0decbe179ccd4fa8\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"38eddd6fe6dda874\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"d8b6a710ff8a99bf\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"90cb0a9aa0545405\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"e91629ecdfbe1e72\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"f2b904efc388cfb0\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"13a6e2b4d42708d2\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"3c96fc23421a4adf\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"c84058532af5b9aa\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"261dcddcf00e1442\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"60a6349f3ca94ecc\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"90a1ca230354f791\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"4dba0267052bebc7\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"2329a5a5a0afab3d\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"6b7048c769746e63\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"f994378a5d60a237\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"531e56ffeec44230\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"b410e9fd90736fdc\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"d6a33c0c9c78a251\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"b4ac0109a36f30c5\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"3885fbd7508e3275\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"5adbed47be9f90b3\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"1459f64601978a95\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b95f4e8538831a06\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"03074fb2e6741fd6\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"de5748912d43bd27\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"f889d74f0453c27d\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"dee34f37eb677482\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"3f3a49733c91f257\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"02703bfd8ee4a76f\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"6fe00bb56cd6edaf\",\"/knowledge-medium/src/sync/transform.js\":\"68af08191928e97b\",\"/knowledge-medium/src/themeBootDefaults.js\":\"36479ce70a48c373\",\"/knowledge-medium/src/types.js\":\"95ab03aa36b530d3\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"dcbbe47c06f0ff30\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"a6aa49dcd12d7a20\",\"/knowledge-medium/src/utils/array.js\":\"c07c7bbd952a594c\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"8dde95f8556ddd0a\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"e581fd73d8e3c3c2\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"eae3fab0335f23db\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"0fd42ac340d2962e\",\"/knowledge-medium/src/utils/callbackSet.js\":\"aca774fa8733d76b\",\"/knowledge-medium/src/utils/clientId.js\":\"5adb97a464fc1b7f\",\"/knowledge-medium/src/utils/codemirror.js\":\"686659b73e8b05c6\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"07c000df0f9e2150\",\"/knowledge-medium/src/utils/copy.js\":\"a1eb1518dc973fcf\",\"/knowledge-medium/src/utils/dailyPage.js\":\"fb7f9149fd05e1d7\",\"/knowledge-medium/src/utils/dbForensics.js\":\"d903a5593dbd4cbc\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"a6bf4fa461f1a297\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"399fdb7420faf3cc\",\"/knowledge-medium/src/utils/dialogs.js\":\"400f98652eba2e3e\",\"/knowledge-medium/src/utils/dom.js\":\"d4dee26344dade39\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"930e6b7707ad021c\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"7dfa07d1bde03e00\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"b6948d108cd804aa\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"d762afe8d453c35b\",\"/knowledge-medium/src/utils/flipSlide.js\":\"633fdc12bad7323f\",\"/knowledge-medium/src/utils/fnv1a.js\":\"128ed81f899f2813\",\"/knowledge-medium/src/utils/formatBytes.js\":\"044fee2e98b70202\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"142b6f806d52dcab\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"a3168caf255ffe78\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"fee6a8225eef0ad6\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"aa6980b761a1d7c2\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"0b8e1e7cb55793de\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"7bb4819a5ab5a1c3\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"934d97643d9ead38\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"225d9875caefd40e\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"0d3d2e2a4706cea3\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"7bca0246c2d60ecb\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"f913e72fecf851bf\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"76cdf9293adfc161\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"cd8842b9f5c3c5f2\",\"/knowledge-medium/src/utils/markdownParser.js\":\"4f0c95485e446cc8\",\"/knowledge-medium/src/utils/memoize.js\":\"3f60f4a8455c9ef8\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"666eafe8ae507396\",\"/knowledge-medium/src/utils/nameList.js\":\"39438aea2b4291f5\",\"/knowledge-medium/src/utils/navigation.js\":\"277dd9d62821dfdb\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"a0b1af7bf60763fd\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"0dad9d61f6a6d49e\",\"/knowledge-medium/src/utils/panelClearance.js\":\"a36590e988a0c288\",\"/knowledge-medium/src/utils/panelHistory.js\":\"1f7cc693d5a73927\",\"/knowledge-medium/src/utils/panelLanes.js\":\"22310dec0d977c34\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"8bd02614e55ee120\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"7686099a23154f73\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"1ec176bd295e30ee\",\"/knowledge-medium/src/utils/platform.js\":\"ea657e195a1e153a\",\"/knowledge-medium/src/utils/pluralize.js\":\"6ba7bdb487c1a9a9\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"52f937f5f5a03b93\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"8419bdec1254fb0e\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"0cedbba624e56a28\",\"/knowledge-medium/src/utils/react.js\":\"a6dca5e44dbf4bc3\",\"/knowledge-medium/src/utils/relativeDate.js\":\"c8537cf7b401203a\",\"/knowledge-medium/src/utils/relativeTime.js\":\"7ed6d65ed9cab4b7\",\"/knowledge-medium/src/utils/renderScope.js\":\"6cf3cd01bf44baf0\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"31627f014d5f1144\",\"/knowledge-medium/src/utils/routing.js\":\"8abe0e1d572ce1ed\",\"/knowledge-medium/src/utils/safeMode.js\":\"26d30aebccaf7e22\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"066adb50af7a1723\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"d526f42222ee4721\",\"/knowledge-medium/src/utils/selection.js\":\"fcb953fc6610fd8f\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"2a11503dd2d1e650\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"258ff4229933bf67\",\"/knowledge-medium/src/utils/state.js\":\"d12d0bd4f77f49f4\",\"/knowledge-medium/src/utils/string.js\":\"24b559e16ea42030\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"d88defe533cdf0b5\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"baa905a71de9dddd\",\"/knowledge-medium/src/utils/toast.js\":\"42a17f1c2146cea6\",\"/knowledge-medium/src/utils/toggleStore.js\":\"836031a16e43b1c6\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"11bf7988ec0e2111\",\"/knowledge-medium/src/utils/userActivity.js\":\"65f4aec824dbe3cc\",\"/knowledge-medium/src/utils/viewTransition.js\":\"a419e778021eb4dd\",\"/knowledge-medium/src/utils/viewport.js\":\"3be3743a51aaf6e1\",\"/knowledge-medium/src/utils/webLock.js\":\"f0061a407f88a422\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"addc272009ad4699\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"7395cd2d5d3a94d9\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"f7bfcf7edc38eab0\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"1512b38319b225d3\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"7161ef9661dbbc61\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"237763f5afac20bd\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"642ed5db15623e04\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"82cc934ae9dee44f\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"e1f031ad1f5266be\",\"/knowledge-medium/src/vendor/react-dom.js\":\"773ca113dd4242df\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"dc8f262af9b7972a\",\"/knowledge-medium/src/vendor/react.js\":\"b152882404d49c49\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

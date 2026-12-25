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
		buildId: "e853c682c919-24bb3eb1",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"f4f948976479998a\",\"/knowledge-medium/index.html\":\"f4f948976479998a\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-c8Y-etUJ.js\":\"ad91693f977cc3ee\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"835967c2fbfa20cf\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DzoxHAtJ.js\":\"57d3b5787b13e53a\",\"/knowledge-medium/chunks/FacadeVFS-B5PWTzDU.js\":\"86989494c83535e5\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BGPz2q8C.js\":\"e862a94d874ab95b\",\"/knowledge-medium/chunks/MemoryVFS-CAwNUpoD.js\":\"022c3d1e6fbdd818\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CoVpsqlQ.js\":\"a759f25d6263924b\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-oRmD3cue.js\":\"b617c34119eb017a\",\"/knowledge-medium/chunks/Preview-BeuGjaGu.js\":\"a03278aab0e34b93\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-Ct2tgvtx.js\":\"79ea9655c0f15788\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-7zNZfEKE.js\":\"95dbfbca80708774\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-d5jSFr9Z.js\":\"0940c96965069b56\",\"/knowledge-medium/chunks/freezeExtensionImports-RswoxHAK.js\":\"27d46e6f6a584be4\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BKhaAqmU.js\":\"4983f20bce39695a\",\"/knowledge-medium/chunks/react-CKPaKPQX.js\":\"9f9759f552ae64b6\",\"/knowledge-medium/chunks/react-CVyL7drF.js\":\"2203ee5dfc815408\",\"/knowledge-medium/chunks/react-CqK_05Wa.js\":\"76709d98cdff2614\",\"/knowledge-medium/chunks/react-D0VT4li_.js\":\"5eb56fa38f9f0520\",\"/knowledge-medium/chunks/react-DBSczcYI.js\":\"879037492cac5ece\",\"/knowledge-medium/chunks/react-R65qpt65.js\":\"1ae64609c3602bec\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-Br5J9FhS.js\":\"cef05cb865a4bd4b\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Ozvp5OIa.js\":\"9cd3f899cd31250b\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BhyyiB0C.js\":\"4560f3154d0d5c55\",\"/knowledge-medium/chunks/react-zTns1_lb.js\":\"3bedbee6310aa797\",\"/knowledge-medium/chunks/server.browser-Ztebbn6C.js\":\"40a7910c38bbab6f\",\"/knowledge-medium/chunks/textarea-Bck2WKOJ.js\":\"65fcc45f1ba3b06f\",\"/knowledge-medium/chunks/ui-Dt1uXOb1.js\":\"6de29f006905f25b\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"e875e6ca6a9e720e\",\"/knowledge-medium/src/appUpdate.js\":\"86968259c4ec2540\",\"/knowledge-medium/src/appVersion.js\":\"e791a6acbb6c0421\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"45ea4d80d44cd1c1\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"5df0b833d6e27414\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"4047796c1b9a482f\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"c1cdfe1ce48180bb\",\"/knowledge-medium/src/components/BlockComponent.js\":\"2093fcee4c3cab5d\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"761bfb726c8e90f1\",\"/knowledge-medium/src/components/BlockEditor.js\":\"c93392d361f9d767\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"580f6f29dba4d377\",\"/knowledge-medium/src/components/BlockProperties.js\":\"56a7cec98f700e75\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"1a213e443100d32e\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"a9b1befdaed75448\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"fa2295e706cae17e\",\"/knowledge-medium/src/components/DividerHandle.js\":\"aec04ac42d4772a2\",\"/knowledge-medium/src/components/DraftEditor.js\":\"8aa5694e667e702a\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"e9062f516ac84742\",\"/knowledge-medium/src/components/GutterPill.js\":\"a3c864662f66a6f2\",\"/knowledge-medium/src/components/Header.js\":\"cad5754a3a420c17\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"172a3d0f786ffc0e\",\"/knowledge-medium/src/components/Login.js\":\"5a7f61e91f59c347\",\"/knowledge-medium/src/components/SourceReview.js\":\"079be60f449334bd\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"a2b7579e68f1da2e\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"c3dabfa16f378bb0\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"65ed066016a66ba7\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"5829dfdb9a7e7ffe\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"a0e91867739c4fa0\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"f1d557e9dfa5bad7\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"dd2a8689fe1496d0\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"46f2f5d5bc6efafc\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"8d96e7e1b25182af\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"9c63de4ebe4c90e7\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"93f9696fe7fc34b4\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"06c7595c2f840cc9\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"0fed93b8af6d3629\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"67ede80fb28b9d6d\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"bce581184c396293\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"721e24b66eca4761\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"2d818cc34226dfd1\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"47690e94b52b6f56\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"0114d74b821f128f\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"6581abba3e392bc1\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"f0292953ca2453ad\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"b1e3fa157d70a0dd\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"a79d40313cdc3428\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"b3123b3af051a056\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"18d659d53347c5ed\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"8f20f74f8d2c34e9\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"11c7a6313f84021d\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"a9f7df377cedf811\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"5ac1e2b836b928d3\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"1dcd7d95a0917bac\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"f7b6c56a828c5b00\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"4b13fc3efb3f94f4\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"166a46d184b73f67\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"cb3e61196ae346ca\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"6960b0b91c57f03f\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"c6b433c1f0b6706a\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"78d5db8427b9642e\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"dc82fcc7b2642b0c\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"03a8cf1c022ac806\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"241c7827e1f8c509\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"38025e37be5b8308\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"71f090a348ddc0a2\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"57eaaea073bd260d\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"94c84e53da233916\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"00cc9f1991aa7755\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"0448882fe2acdea8\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"dbc43e59c28952c5\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"d1565aefa721ed90\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"406d9edb6e0aaa2e\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"d0a27bb5f7441e6d\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"014ba186dde31e03\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"72b0a2b3336361de\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"60d0ea23a616e1a3\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"d85e470ecbaf442a\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"a020f2ed95157aac\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"af7f03fd710ab0c4\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"04068ffccccd2cd4\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"1d39e7d72e1c2569\",\"/knowledge-medium/src/components/ui/button.js\":\"ac6729ed570c0479\",\"/knowledge-medium/src/components/ui/card.js\":\"36a209446effb2e5\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"0550525b5bf3ddfc\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"fd8662ce06bb59a6\",\"/knowledge-medium/src/components/ui/command.js\":\"b4424e202bf5bad5\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"1371f8b3c0789196\",\"/knowledge-medium/src/components/ui/dialog.js\":\"8269357f9d815fc4\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"d49f90e5f62eba12\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"421fde39b4b38443\",\"/knowledge-medium/src/components/ui/index.js\":\"f8d0f0b960066dd0\",\"/knowledge-medium/src/components/ui/input.js\":\"fb8f91ca14b1479f\",\"/knowledge-medium/src/components/ui/kbd.js\":\"5f25bcad57b02386\",\"/knowledge-medium/src/components/ui/label.js\":\"6f389ca55daa99de\",\"/knowledge-medium/src/components/ui/textarea.js\":\"7f661dbd9ab59041\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"89d286ba4191c06f\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"fc2383b19218f26e\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"1eb9bcd916fff16b\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"c0df8077e5165eb5\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"b96e35961984bc04\",\"/knowledge-medium/src/components/util/error.js\":\"35182167bba33523\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"65ad904719fea974\",\"/knowledge-medium/src/components/util/suspense.js\":\"1814ba26d525d6c8\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"87deccdf06211009\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"279de34eb3ab438e\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"8910f796623a9c51\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"ce730068297dd5ad\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"38928a7cefc10fc0\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"711a7c6435c651b1\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"28c4118efab96199\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"a10704aa15d718c4\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"f223d4fc5bd7a34d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"51fa2b5a0c7c0351\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"18b21f52572adea1\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"3dc51c82d0065c3c\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"38cf70e2dd61c2fc\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"f21e2deabcc31f0a\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"d4bf084b2b9ad1f0\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"04342f16593b1edb\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"909a0507fdf657f3\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"480e7893fb71cf70\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"f43c7d3efeb2e64b\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"e5f6918eac2e0bd0\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"a08a107b14051e38\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"10a7f8dd134541d7\",\"/knowledge-medium/src/context/block.js\":\"8433e6fc38a0b745\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"59b56a188aad5ce9\",\"/knowledge-medium/src/context/panelControls.js\":\"17a48c98151ea4ec\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"81b9b0655cff6f6d\",\"/knowledge-medium/src/context/repo.js\":\"7cf7e908c653fa66\",\"/knowledge-medium/src/data/aliasClaim.js\":\"bdd3dd7267319622\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"81ac606d2488b254\",\"/knowledge-medium/src/data/api/blockData.js\":\"9acc0fddc7c2d02a\",\"/knowledge-medium/src/data/api/blockType.js\":\"8c2feb3ce2f86d0f\",\"/knowledge-medium/src/data/api/changeScope.js\":\"ce8a97ca283467cb\",\"/knowledge-medium/src/data/api/codecs.js\":\"dbdd2840f537acc3\",\"/knowledge-medium/src/data/api/derivedData.js\":\"e9280fd382de0d81\",\"/knowledge-medium/src/data/api/errors.js\":\"d6f61dc21bafc4f6\",\"/knowledge-medium/src/data/api/events.js\":\"558a8abe0ac88322\",\"/knowledge-medium/src/data/api/handle.js\":\"bb03c4d38093e7f6\",\"/knowledge-medium/src/data/api/index.js\":\"d80556ab8de316c5\",\"/knowledge-medium/src/data/api/mutator.js\":\"943ed3895afec2c7\",\"/knowledge-medium/src/data/api/processor.js\":\"425bc9b9f346bb34\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"0fae6fa7e6cd262f\",\"/knowledge-medium/src/data/api/query.js\":\"b26773003d364f36\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"9f82f2fdf28faa48\",\"/knowledge-medium/src/data/api/schema.js\":\"bb03c4d38093e7f6\",\"/knowledge-medium/src/data/api/tx.js\":\"bb03c4d38093e7f6\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"43b25021abcfeb8b\",\"/knowledge-medium/src/data/api/user.js\":\"761702655c7fc949\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"145adba2d5b7cf76\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"b1ec54e6044819c7\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"499850528dfadf0b\",\"/knowledge-medium/src/data/block.js\":\"acb607d7c8aedf01\",\"/knowledge-medium/src/data/blockCache.js\":\"fe4cf915e14ee8b2\",\"/knowledge-medium/src/data/blockId.js\":\"e849035c32b1850b\",\"/knowledge-medium/src/data/blockLiveness.js\":\"7fc61a7393a2daf4\",\"/knowledge-medium/src/data/blockMerge.js\":\"1cc5973c89108bc2\",\"/knowledge-medium/src/data/blockSchema.js\":\"e32a2c5535957e46\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"e283fcb9f496556b\",\"/knowledge-medium/src/data/blockTypes.js\":\"77147e80698797c8\",\"/knowledge-medium/src/data/childrenView.js\":\"c50c5edf43e875f4\",\"/knowledge-medium/src/data/clientContext.js\":\"13a17a5cd6aaf552\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"53f21e8b327dc167\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"c156ebf86e9e93b2\",\"/knowledge-medium/src/data/derivedIds.js\":\"dcad7f90f13d6a25\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"33119877f8953292\",\"/knowledge-medium/src/data/facetBridge.js\":\"0b4c52ab415ff011\",\"/knowledge-medium/src/data/facets.js\":\"6a2735e54a506fc1\",\"/knowledge-medium/src/data/globalState.js\":\"45e1a3327760899c\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"0f2503c616694fb7\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"39194c4b913d6b35\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"ecca93c3dfe0c76c\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"06e6d9dabe780be1\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"ca78a599af8e4fec\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"2d3bec3f083c551b\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"43b075b4801094f5\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"9e1773c5163643c7\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"5eaf220a030c8531\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"00608ec0952d2fa5\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"7b327c4929387532\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"8d4f55d18c2a6a0d\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"4dd949b97b6ad732\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"c8c95a1ae001ede3\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"63f6e80b23b58252\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"bf21b7e6a6a4c767\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"34719feb6b33faf7\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"33d34135ca1e6cbb\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"4813344ca7c9a41e\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"2ca465a0985d9a32\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"4b9933a5d697b95e\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"54ac767d60237e7b\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"9434547e54795085\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"89031d2c030d4585\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"47361f1801b91ea5\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"f328e7cc0acd738e\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"44f4a63c453f385b\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"5f2b4ad11b0ec0ab\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"242da3c7b5011b71\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"90cd0a023121a7a3\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"0488ce02810d27cc\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"97982a9a4a26e572\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"ac4a7416bac5bf3c\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"e9ca932f3a494574\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"ca3cf04a2b7b379e\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"512b2695c4400dab\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"812a6a349c21ca76\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"d1a824bde3dabb9c\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"e443e0df403cab0d\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"71634f8f07139e4b\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"84df4dabf1445ed4\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"2a9d9f9ce59b8e0c\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"2d140155ba031bd8\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"33945730ab83441c\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"97bbcc80b4c95676\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"a47d4908df09baaf\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"1a93a8c096e2b9a4\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"16a9c312af0466d9\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"ea56aefb96cb584c\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"25cfd47b5c3b7b52\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"93badc2e0d9ffc91\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"597fdc117d822571\",\"/knowledge-medium/src/data/invalidation.js\":\"3315a6545f7a85f9\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"409aa71c79d2c578\",\"/knowledge-medium/src/data/kernelPage.js\":\"88fa695b03738d45\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"73407bed820f9078\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"3bcb6c74a820a26c\",\"/knowledge-medium/src/data/localDbStorage.js\":\"284c65df724a0713\",\"/knowledge-medium/src/data/localDbVfs.js\":\"9e7c2ffa72b1915f\",\"/knowledge-medium/src/data/localSchema.js\":\"b25826f52d233001\",\"/knowledge-medium/src/data/maintenance.js\":\"e79221856a8aeaea\",\"/knowledge-medium/src/data/mergeProperties.js\":\"64538df7da7f68a0\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"0572ab350af2ae6a\",\"/knowledge-medium/src/data/migrationsPage.js\":\"b367e36f7cb2112a\",\"/knowledge-medium/src/data/mutators.js\":\"741f54814b7a9bd1\",\"/knowledge-medium/src/data/openEditorState.js\":\"cd4a49bb3173de0d\",\"/knowledge-medium/src/data/orderKey.js\":\"8f7739f67b51ed91\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"0b8c270878d7e6cb\",\"/knowledge-medium/src/data/outlineSurface.js\":\"6e8234ebbad5767d\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"29defadedf2fa241\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"01d518e371a3395f\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"d3bed481f984f140\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"7d68f4541908aa24\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"c7ada39311547846\",\"/knowledge-medium/src/data/properties.js\":\"4f14e0d54ba05253\",\"/knowledge-medium/src/data/propertiesPage.js\":\"2fd70bdfc005e916\",\"/knowledge-medium/src/data/propertyChildren.js\":\"7cc85a3516b38015\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"90a5b6ac181dbc2f\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"0935a4a59ebab855\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"183e4477ad744aac\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"3946325991ce5d36\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"ca52d00d18658538\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"1c7acf7aa57c2b6a\",\"/knowledge-medium/src/data/propertySeeds.js\":\"78f623cddb3e73f1\",\"/knowledge-medium/src/data/recentsPage.js\":\"672cdf2c5f0c21c0\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"be45b8f83352f22e\",\"/knowledge-medium/src/data/referenceBlock.js\":\"fcf38ce52e53f175\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"75445a7524f89c64\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"e68ab0c3e408f163\",\"/knowledge-medium/src/data/repo.js\":\"d63ee4cb3e6169a5\",\"/knowledge-medium/src/data/repoProvider.js\":\"9a07341caf5852f8\",\"/knowledge-medium/src/data/rowProperty.js\":\"7a01dc5c1250009e\",\"/knowledge-medium/src/data/searchFilter.js\":\"7f590815ee6f2f42\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"a806e7ccbb5db48a\",\"/knowledge-medium/src/data/stateBlocks.js\":\"d23cfe252fa72133\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"88b76b8770f7894c\",\"/knowledge-medium/src/data/structuralInsert.js\":\"358f73ac7bc58d1a\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"61111fafa6df0a52\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"3b3946b0f2a17e10\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"abdfc3169679a64e\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"6a281b93dafe0a8c\",\"/knowledge-medium/src/data/targets.js\":\"9ab61f45b9e5b8f9\",\"/knowledge-medium/src/data/typeColors.js\":\"619d9d7aab8d3eef\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"5e11e2cbbb0d06cf\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"059ed2a7f111ce61\",\"/knowledge-medium/src/data/typeExtraction.js\":\"097b587d6d5f4a17\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"adedaf8df1484c77\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"a45b85320fcb6b8d\",\"/knowledge-medium/src/data/typeSeeds.js\":\"1c927775d208acea\",\"/knowledge-medium/src/data/typeTagger.js\":\"be3a17e6d03d2b48\",\"/knowledge-medium/src/data/typedRecords.js\":\"e2d866f5e93967bb\",\"/knowledge-medium/src/data/typesPage.js\":\"bf14e30a066024a2\",\"/knowledge-medium/src/data/userPrefs.js\":\"699043055f058bae\",\"/knowledge-medium/src/data/userSchemasService.js\":\"386e5f5dd6a7047d\",\"/knowledge-medium/src/data/userTypesService.js\":\"7159799a2c06c97b\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"6b95f19dba43584a\",\"/knowledge-medium/src/data/visibleChildren.js\":\"8e66281c03b9e918\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"5c0afa1090864144\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"c0546b29c3fafc3b\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"a8cb08b6644466eb\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"16cdde91811762e2\",\"/knowledge-medium/src/data/workspaces.js\":\"34a7f469df0fb7e6\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"50ed391890a69ac6\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"eacf93c6a8a9a168\",\"/knowledge-medium/src/editor/atTrigger.js\":\"a914418895a1145a\",\"/knowledge-medium/src/editor/autocomplete.js\":\"524a5dbed6039f0a\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"e95202f1a736d162\",\"/knowledge-medium/src/editor/contentFlush.js\":\"d8a50e2e713587ed\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"733939d38861b142\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"3744a909fd48de70\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"570822396c53807e\",\"/knowledge-medium/src/editor/insertImage.js\":\"164caa8cea4d17fd\",\"/knowledge-medium/src/editor/openReference.js\":\"d37ce16501bf52b9\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"37229716f412432a\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"cd1322dafcab3801\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"24457b944638bb3c\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"44f3f93458d20f36\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"f3b760a7858efb6a\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"d8d5899aa652b5e3\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"3e1dde59a052cab5\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"93c248cdae22dcb4\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"de6babd976e39663\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"6cba12b8eed1f134\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"15fab726b98ff4a0\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"2a32adf8ec0ee24f\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"161e8324614fdc53\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"619d2517993be85d\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"433ffd88fd88fcbc\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"5fa39f13559778b4\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"b0895ff10334fc01\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"de2056c062ef6bc6\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"73f19a402e012e40\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"43d1e171ad9c7f9e\",\"/knowledge-medium/src/extensions/core.js\":\"26020bbddc511a96\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"b8333d34866f3a05\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"dd7627e7cb353f74\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"443c94f0d876c805\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"f79f48bd73349a9f\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"f036b09896036057\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"48427abd5fd5d2c5\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"bac7d581a71d0612\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"ba0ebed45b20928d\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"3152204f50dcc5f7\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"541134f4ad8ece9d\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"81931a5691f88627\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"6ba0641b5b6ca5f6\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"8333b50a2c6be4bb\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"e881ee334fcbb19c\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"41477934f37b4065\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"b1af5e52ef6f6db5\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"5e9810f01e4b9aea\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"cc1b4a83f6870c1e\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"ef7f8b429eb95749\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"7654eded7bc2d47a\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"7100d6180212b10c\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"e3423e7d8788bfe5\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"b1689948021b1304\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"4c8397c6be6ad562\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"7121f721d5c2f31d\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"04d91873388ce892\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"cc5c5f9451e09844\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"ce0530f3956c1baa\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"f0e6fd4bc5c09141\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"0bbfdfc2e17b5ccb\",\"/knowledge-medium/src/facets/facet.js\":\"c5285f10e8dacbe3\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"0879e2d303e2e32f\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"b099e0baec6b9ed3\",\"/knowledge-medium/src/facets/togglable.js\":\"c4f9dbba9049c595\",\"/knowledge-medium/src/facets/variantFacet.js\":\"a5c3e895f0edb92f\",\"/knowledge-medium/src/facets/verbFacet.js\":\"cb0a47ca3e466356\",\"/knowledge-medium/src/hooks/block.js\":\"1ff07b4d76df8944\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"beb905987a2fd4df\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"b126ded0eb5d875d\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"73beb6c43d3f710c\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"3cdc30f38d5b096b\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"914bd29cb7f8a26a\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"932995adbd2dae43\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"b32a90a7e0fa2d0c\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"a5cba35d794fa095\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"a325b2f77def2961\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"2e169511a8832835\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"a4962aea7f6fbd97\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"36deee7913f87b61\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"924a22360b3b207e\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"3c30e539bb89cf27\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"8963317f8a7b88bd\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"28bcf466d70bbc4d\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"cef0acaa5ddfeda7\",\"/knowledge-medium/src/lib/utils.js\":\"36feb89632023c86\",\"/knowledge-medium/src/main.js\":\"35650c32e017d3d7\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"bfde53450f3c0c4a\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"740092fcb9f3bd39\",\"/knowledge-medium/src/markdown/context.js\":\"bbc35a2e25ec2e16\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"148229aca05e0066\",\"/knowledge-medium/src/markdown/extensions.js\":\"0f71f2cb095ee0f4\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"fd72eaf8c4bb57f2\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"45012e61d322b005\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"506b015cd1440ffb\",\"/knowledge-medium/src/minimal-editor.js\":\"93bb394fd91877f7\",\"/knowledge-medium/src/paste/armedCut.js\":\"67e389f897b310cc\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"bafb6248142776a2\",\"/knowledge-medium/src/paste/clipboard.js\":\"43c77bd0482fc073\",\"/knowledge-medium/src/paste/decision.js\":\"359fa5a699dab2c1\",\"/knowledge-medium/src/paste/operations.js\":\"485062fb5f569309\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"6336be94de7b5327\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"f34593aeb8bfc8ea\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"e251d374fec35958\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"f08fbf5cae1285ba\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"bace2efe796d01a7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"0827ad6ffda66785\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"e770d480ce7077f6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"acb347eb511d4dba\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"c694d95f8c2792e6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"c85c139607a02b11\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"b9d29a9c62df51a0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"9bd4c64a3a3fe469\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"f2f69d9eaca1e1a4\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"f05b143fb74614d2\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"2c88d2f1af0db5bf\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"c3a5f648a438a4f2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"a87068ffc10cbd14\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"45272327a50a2f6e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"adecba1fe0bdeaf6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"f1f301e2a72822e0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"806d9aa1cb8c3f75\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"77d3d681b1447a92\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"a0667eda1422e8fa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"af1fb5098c67c55d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"524f24e3ce71b811\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"aaf8b5867b574df1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"51ebc0729ab41bd0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"3c0cee6f2acfd11b\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"e2aca38462b6bdec\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"77f22684bf9a65ca\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"40090f51a6158231\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"33a9d828adf4325c\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"7454bdce89359df8\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"e0d8f7dea8b24955\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"ff5391503b2af1b8\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"c5cc7bd53012efe7\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"6ead6c2c0bd53b44\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"45a0600a796566c1\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"543ac333d2220bd0\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"266965a4805087fb\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"b79dff75c834328d\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"8f90fec96e557af5\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"7113c4a8390f2795\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"501daf346735ad84\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"ee9006835d142d2c\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"7f9cdf5891070667\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"1e0cd7a05fd286cf\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"95740e9dbe0db25e\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"35088b63ae9b19ac\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"5734f0c91de46cb7\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"3abb87d814d31a58\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"50d9d64ca32e9d44\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"f0cf66ca3c5ad00a\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"ad7a13a1e4ec5908\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"c2c9681153d43144\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"7fbe31d85d8f2605\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"0bbe967a33e0766d\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"35aef3bef0bf231b\",\"/knowledge-medium/src/plugins/alias/index.js\":\"049d34b8255806da\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"390a2ac0d5c3de2c\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"87b9a1121b752fef\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"ccfeedeaf474a8b0\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"230462978b0e6bb0\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"9a6af4ee4a5f830c\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"288594615b3f0025\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"ece06436cd60586d\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"64123367d220c2a7\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"7f32adc2d4b43f78\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"d338f6be50bf9e1e\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"c6525d12d7474f76\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"be08e650c790f52f\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"ac6ee2530aa7de22\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"18db616467f02c27\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"dbbed16c6ef035b6\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"b46fc6c769aeaeb4\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"3bc9673ae50262eb\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"d03960936d8dbcb0\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"db4451a6259804c7\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"c0915ecc2d903614\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"61453d1d4125d62d\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"902058aea2ef5f58\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"98c703d2b6e126a3\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"16999f52eeccf03b\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"091793bb3d3179c6\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"1d8ac0db67686cd2\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"436eee181b7dc5cb\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"5d618a345477c640\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"66f61c3048ec02ff\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"ab1c7d2e6615f2a4\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"b9a9cd302b33fd64\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"ab9b96139836562e\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"3d69e11e6f5eaf17\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"118016cc8d7441eb\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"7eb4c2e66f20ee2b\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"eabf527d0d2a02c6\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"2425ebca4bf7f2b7\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"eebb163f45dfa162\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"5f2692a784c0f1a9\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"c8fa9a89d7e3ae05\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"62ea6b5851c1f804\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"3a36f90761b36ca1\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"e6343114644a13b2\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"a77b9f408de09441\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"d55bfda408d46c0f\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"a15dcb86a945a567\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"54fe10b6f8a93093\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"4d162dc550da95c3\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"e53bb4f635591c91\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"7470e330e10185b2\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"acd31ad3a5b32c82\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"4b017d30932d6866\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"7a44a0c4cf78bd54\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"aabdbca86908b161\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"568d7902788d3c6a\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"3715a80989b10ab3\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"b82243cc98f49011\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"9ecedaacf6e0df17\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"15690ffce7f2204f\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"969acf071d85c52b\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"20c6d2b47fb7b963\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"82a9a76b109ac0c3\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"6534a1ddd0026710\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"ca763b5358f5a11f\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"bb29beaf1ccce00b\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"6a52a7c241ff6847\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"580b06e77b232a08\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"8896c8aa3a341218\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"39b5009bb7f64e6b\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"64aa23da5f8b89c4\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"4d2854f66b9c843c\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"c4f41816c7efcdc6\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"378e86bea9383037\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"d9b09fbb71bbf0c9\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"d33f36b19784ab19\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"95a47d514363310c\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"4be092ae2be617eb\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"ed696eb33f3bbf5d\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"fb406fffa5e074df\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"bf2585b7af9b1e83\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"74f1176cf1c3e89d\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"a72506000ce423e8\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"3ea46a50f3e2c3e5\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"f81d52bcaf6c2c74\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"a68f57fa0dcc95af\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"e6f9c8dfddfd65a3\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"f3ea7b85e0cd2348\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"70b51a8e207603d4\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"04a24b5d35ba5f5b\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"d7124b9b95b506a9\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"b58204196d5d0b15\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"81b041872c8b63b1\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"de75cfd25a5a6f63\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"d96a79a0beed58c5\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"1c6b9f7108384be2\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"3dc4d7dea099149d\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"0a4f1430770dcc06\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"0a585463710137e9\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"ffc162e82572ec96\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"67a96f71c1d18bfc\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"9873559c80fddd06\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"b6afbb063716fab8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"55656a38a59557bd\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"6a1050c5d9980109\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"927fa4ee3a4fd36b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"3039d8504ae27736\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"93e6072cbcdb364b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"4f1bbfc90ba51646\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"12078f3bc59cac3f\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"ee677c4fbc0deedf\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"afddcb187fca607f\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"f4006158c328e63a\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"48735824049189e0\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"58a6e2fd728a69b3\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"0ff7f093c9ad173b\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"4cd7400089ac865e\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"1cf167b67e4be7bb\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"6e475f1b1747d83f\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"dde4af3538d83c44\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"a985bcbfdf4e22ed\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"c4d22be732b4a22d\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"59c876cda603e90e\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"8067f76988ea6aa6\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"2f55618244ca59c8\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"7a70b336de918c23\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"ae666678c3591981\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"248005023beab8c4\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"ae9f6927609662d2\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"4e649ad30e698f8d\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"0041fc8434eebd61\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"4f9df7c99a910759\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"47c3ab5bc896bc09\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"78d0cfabbeff543d\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"cc7a69f07d8c6331\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"fab8f72f400ff97d\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"b39496e9dc45eff9\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"e9e07a8fc82c45a7\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"e984fb6bc48fab8b\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e95e1acdb8cf918b\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"9c6ea7e6d167bc2f\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"95d7c5b285548796\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"203dc039b2e0bc1a\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"7584d48c814e9e2a\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"9eb90c27b5a5273b\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"bef6d32ded8b947f\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"9621f3e1c0838ed1\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"13878f80a1330c5e\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"cd1e62c1bd832b52\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"c3be5db778e70acf\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"c43701abc01c246f\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"c92726a79b939170\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"c09e91a4d903fece\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"e02fa0ffb70c74d6\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"355f1f4e8260bdab\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"e616148f933e940f\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"09f1d2e4cb832249\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"193cd439967c8308\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"968c0c1d2990fdf5\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"3b8e9edd1b73ecd3\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"d72afbf20faafce3\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"65871550930367a9\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"3bb7683f9d95be3f\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"3f1830fa04d30898\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"6c1ed89617315818\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"6ed46db5cba7dbe8\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"0da4cf48458dffbb\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"28e733abc6de8732\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"c10b28e20e03a7ac\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"456d62a6f2761e5a\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"b126039919f59f90\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"0ee1cc2a658822f6\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"9a4221c53cc7663a\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"28af516554e231b6\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"6e0bf6862e984a12\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"cea2a1f71e10f01b\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"f50d80fe2fcc4d4d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"f9a41b8076c0a9ef\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"aec7313f547029aa\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"e6b8726600dded34\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"acb90aa49bc56453\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"315581d20f3c426f\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"e0db8fb6dbe43025\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"adcada16c415db45\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"d50e58a1ac2a1224\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"3941bb5477ae8ca7\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"9d510fdcdbb54dda\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"c04711961d56e624\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"555cf22a09f80ae4\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"b42cefcd2131a363\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"d23080fa9c6e9d7d\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"0cf5485d2d02287a\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"7119d3573458d78e\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"b10c344718869c0c\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"0404b1c5f4255a6b\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"51bb4ed52502bb5b\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"ad3c379f1204f293\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"760e470145eb22ff\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"e2482df284598e6b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"70d544fdf7172570\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a469f70308356df0\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"955ab4c95a400eaa\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"c1200e006fd9fd8e\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"51be9a62d8f14610\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"c519318c4c2bad05\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"f3b34b2f1e4659a8\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"eb7a8bcadbf6f9ef\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"5f40eab2d7940140\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"4d9b66c786e681d3\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"8add06863d62d498\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"11124c21ec262b10\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"8876e6a99262da0a\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"521f5826813fca73\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"1efdabf2ada2066d\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"523ae448be3f0604\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"f787ed95245188a9\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"7d9bee6864b1803d\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"3d5791f7dfa0c6f7\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"98d163a26da026a3\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"bcefebe4c6aebd94\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"afe84ba7ab06f74e\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"b4d186e2db7559f4\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"c0d93842f39e6fc9\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"17bf980240911170\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"2234de82b774d502\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3b9c8297164c4025\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"2a5fc64a069de9de\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"901d3708b57bf342\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"20fea43e4e34e14e\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"b49da5a3b268dcb1\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"18d584b50ec60273\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"a59c1489290479c1\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"08c86bb5129f3151\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"6457b5fc91782209\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"394bed5a0e97e4a1\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"9a3b6fd50c73223d\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"2dc0d40f9f2739bd\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"9c99a36f71fbf3ed\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"e5a87db31c62afcb\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"3301e078af67d373\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"641a32de8bd1706f\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"073807849ba07e69\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"38c5272b9c65bf44\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"70ca3266c8808288\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"ae89be0028c388aa\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"bb83c09a9bb3a702\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"3bf85bb7e991407c\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"16fce454d75cc21b\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"ff6fdafa66a41e4a\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"612d0c92af763629\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"abd2ea8aef2b3986\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"de1f5e708c8d9d5d\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"e49d2091f43b5b01\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"545eb1a15938b37d\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"4f8b264a1230670e\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"d2e6eecb6641b0a8\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"f1043c4820ceb048\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"baf0c886e7fec4c9\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"a3ff06d262b90464\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"13c74892a4a21dff\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a4edd13d261656d5\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"bcad13af88aba6ea\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"4421c3b173165387\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"192a59395952dc1a\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"a75d50c10bb7a6e0\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"749b5a2e206d6da2\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"14c61c8ac3e431dd\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"0e52d41ab0d2f5a4\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"e759725fe9e71171\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"d2417432b0fa06be\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"4602cc9b57b8ba13\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"6027ae078d4ffaef\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"0b598840b69d2309\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"a702a98b2eec31a8\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"7f6e3a9fa6f0c562\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"7843593998e17b47\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"c7991bfc927bbef2\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"440d4e44aa0c9d0f\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"08bfa48f3e6c8d47\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"b4fe5e42efc2575d\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"58be852602363fc0\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"e84cd0c5bd461515\",\"/knowledge-medium/src/plugins/geo/index.js\":\"7763d4d78479fa10\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"6103ae7727704e26\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"928173da8da6e1dd\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"8778839b66379b7a\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"7b1ba17b9a9c1c29\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"8426946dd913e7f4\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"2632fe30dee67db2\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"8c698291e98b2e34\",\"/knowledge-medium/src/plugins/geo/query.js\":\"c34c2653c139d09b\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"ac08c7f18385ade7\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"be3f0a99ae2d5ae1\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"7a8b1e84a782bff6\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"5cbb5cdd0458dabe\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"5b3499e5bb6b44e4\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"2a411ac31fe1b8dc\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"40d204acdcae3012\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"4c241d7c8ec51205\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"1e2bc8c30ed91d40\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"704a95a1a1c7158f\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"494e44721d04b339\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"bf773d6f6655886c\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"4dda8ec5b2a356da\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"4ffaface6bf76541\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"443d0dce3f351e3e\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"adf13778123ee2e1\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"58a6fe6e9914543c\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"baec89f6409f13b3\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"bb060bc7da0df2bf\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"7c1b0014f235122f\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"46bcf3ad81be6892\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"7879db6f9670687b\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"24654d2d435fcb98\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"8ffcb6d0caf572ff\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"d2fabe2bc2e65041\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"af397a796690ad4a\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"ffde66afa304415d\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"065bcef5b0673506\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"96f20f23b8e0435b\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"631938b50e296d9f\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"072cf4b96e917d6d\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"f672fcffcf782e07\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"bac993599753cd5b\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"615702d7f72cc59e\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"efec419cb5f68cb1\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"64231a26da9baf41\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"97b619efcbd03745\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"17908b8dabad0011\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"bf0d779364029f4f\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"ef48cea083772c0d\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"bc053bfe7d6aff7e\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"3e9f0f14c90622d8\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"7970cd96a2e1da3e\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"bdf9500f45b4bfd9\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"c9eae1c4495d8c87\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"70a2d6da444526cc\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"8c3d8ae3db5b21b8\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"3645f9c68880cd60\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"c6cfcf683c35a1b3\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"ffd0f058a6750225\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"c1365f9273e3e923\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"6660682ec7e54edc\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"f227f190619b3139\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"fe133e22b079ed46\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"fc4caab4577a208a\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"98dfe881e478bf99\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"c130681b6c73ee96\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"34dd19c5206c7a8d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"30ffad3cf2181a3c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"c19a1078a61c7838\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"0338862d20c681fc\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"a5bffce29f49bb3d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"a2ddcb7e3e7c756b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a0472fee12d88995\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c4dfa654336975c5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"0bb2fbfa8a492bdf\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"f5d9bf67ce7c5aac\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"5d7c0f197a225948\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"881b5842d4e27093\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"561d375fbb6cae63\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"35c683fd30d3b0aa\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"3252364ece390deb\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"b17f15344dcf1ed6\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"77e161f09e908494\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"cd5ba9dab43a78b7\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"9b0ebf9ae4af51d8\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"d7ecf074ae20f4dd\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"3cb615f18c76b3fb\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"1eaf8fa753251fcf\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"50e8cac1f8bac7ce\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"99ad6cca20b9f592\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"79187c98cd5643ee\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"57b3456dc425317f\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"eb4774e1fec5e246\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"8a77d0d6c33e6502\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"e74eb8a23fc2487c\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"d40d2256dd8f7496\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"2ed9e2666c534424\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"8a1a4bb7e507226e\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"4ee3af3ae5c28e21\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"097f2c6513e5259c\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"8f85095c2ade8255\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"c36db4a29d59f83d\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b341e09c42ec6671\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"9066d5dc5b6fbc4d\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"829c429e5e4f27a0\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"f62982ebe3e596f7\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"3d447359f318d276\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"a6e2de43c2bf1a96\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"abde6d9caab7f188\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"336f59eb9b68682c\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"3f90dd4c9df3b1b8\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"3f1511676fbe47b9\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"188cbfcc8dab2a6d\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"961b7354a49b73b4\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"19b4fffea85b0812\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"10fcf224518d981e\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"d4e52fce60130729\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"6edd41abf4fb4653\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"3d19a44df079fb76\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"681a9e9a8fa10b4b\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"6ff4aad56e5fd91e\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"1b49c2762d34df16\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"34599be318b4d658\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"2d3cf18663210ed5\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"7a1ca8f9c91509ae\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"171e25a716aeec57\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"8e350b53872d105a\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"8709eeb23bc659e1\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"fac376461022a915\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"bfef74d03722eb3a\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"cc61f4445583f597\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"d6f4c2fb8e7f21d1\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"a686dcd42cd15476\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"76dda867a735e972\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"a57b2696f33ea414\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"d116d24eb5f2e667\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"c056cef6e697bf2d\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"5f155349729c8c9b\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"3258474abae79eaf\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"be34dc128011e97c\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"80dad04c542b13f0\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"732513c01a0b1ded\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"f8f7741db9c6f495\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"aba728c9d0228f09\",\"/knowledge-medium/src/plugins/recents/index.js\":\"8a758f6c6c6f524a\",\"/knowledge-medium/src/plugins/recents/target.js\":\"03dc4b044e37d131\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"b55a4fbca8681fa1\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"9bebf22633fbc6de\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"4572a604b46731a9\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"9965080287457d38\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"cdf0a1f983534bf9\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"7ff40497e698cc98\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"038045b98fa805f6\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"0150c0b5f5f1f361\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"a6d627d49c9fc395\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"07207fd2e81434fd\",\"/knowledge-medium/src/plugins/references/index.js\":\"bc5270ae8ab03dce\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"f6917c8625a86a95\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"de3b847f1e3540f7\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"8a270461771c4ce0\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"7b7c5eb6040a51f1\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"af063d5b65f8365c\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"e0755f2d7623cef9\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"fdc57b997f6380b4\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"1dfedc8bb3b0597d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"84ed0382357fb201\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"ecedea74d117f488\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"07c4301cc7d5476e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d8cca8d001925598\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"76c71bef83087083\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"fbc99694baf86b42\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"0ea2f065a083ad0b\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"084a931ce1f3083f\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"00dda4b486a9c45a\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"b8f3fa0277b4e295\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"5ddfa59f6e40a364\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"f542f7245f8ef169\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"af684d4ccebb81c0\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"673e436dc87be5e7\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"d51a374a9b04c004\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"dfbcfe9f0537014b\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"abcbebb2b58e073e\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"de8055c05a3ed52b\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"ca20ad9a4d129519\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"3c93a8d89c08e947\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"d88cb62ad3d6dcfe\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"616899001a6bf586\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"d729d59d1e835f35\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"767bdc19691e42d5\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"274045bad0c943a2\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"29643c0059963fff\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"15c9c82b7a3a591a\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"b2eadc80a934b2d8\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"17b0cc30114de195\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"5cef2505cccb2a2c\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"f1f17ab0217789df\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"6d47ef27512636ef\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"578a5c80962d737c\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"7fc78efda128d477\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"6486109449419307\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"3b0ac33b6531edc2\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"65b9592323722fba\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"e74c1d274a8ec777\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"3fa838c1a19c2df7\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"7c9a6a73f4d7f103\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"38bd364ef81889b7\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"ce701ae586ff16fc\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"201159530653bab1\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"52e380998d91289f\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"103ff16244c16d25\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"006e888cbb2c0032\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"e01b2c0d7b5e87cf\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"40b751b44eab78ac\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"57ddf74cbd8c0260\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"da8839f637569b89\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"3e9aecee399a6bce\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"50759d4ac30829e6\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"9153d97a424bba5f\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"14dfdf327bcc4759\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"2376b012ac494c46\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"3b2dcbe27bd48304\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"26842f9d38edab11\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"80f1bb5cd874475e\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"5b1cee30e5e2c45e\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"d026311bd297e8dc\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"cf654f5c0c16088a\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"13194d33ab362310\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"df0ef5a61e2145ad\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"b574b7bd6396c816\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"86b4a66f47035e2b\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"9aa9530001e39455\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"da6890b8047f5bf7\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"834c24aa2d6d9fb2\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"67a23663b5e939bd\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"3c9f4591a9a021e4\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"e0828c918b5fa8c5\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"0555b132c68b5b7e\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"45048a2d7ebc04b3\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"ed461990d8c4efb2\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"5d58233f6734144e\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"9be6b7b145ee353e\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"2ac75f92a004f1d0\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"695afcf58871fc19\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"aa91fa5393e2ce3b\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"bc47764589a61bb4\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"adcb3cbec9e5b3fc\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"c04320bfa7be7522\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"0b89fc4dbbe9ecdd\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"94696053c0ed19ff\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"30c3a50d741c1cf3\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"da6420dbccf0ea3b\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"e80d7899da51114c\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"1e831e94bdca1227\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"240f09179f0f294e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"36c6723561f5581f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"bb4386a54ef88167\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"8e4c3452e2f8b0fb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"c0a3357601c9bc44\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"64a8830e5cb622cb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"b31f4200265ce986\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"9ce719192aa265c0\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"680083dad6dbd43c\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"63e96523e768475d\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"03b2597a96c6de19\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"86b6da493794c81a\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"3378b5db5440b0c3\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"c2268b785022a1a3\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"2945e48a79df3b01\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"35adcfd79fb811c6\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"521051e6894810cd\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"9668841ab2d9dd90\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"bfb0e852c8acda1a\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"50dd8ed51f32dc07\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"2ec5bc13bdac7719\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"0d33d2d3eb98f404\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"db88011c1458f50a\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"d2a1b9b78e36b6ab\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"a610e74492f093a5\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"7f641d2a82944f25\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"5f3918b32e237f1f\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"a3debb9aa586146f\",\"/knowledge-medium/src/plugins/tables/index.js\":\"871a7715c76b1d37\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"68abc165ec6e4dc9\",\"/knowledge-medium/src/plugins/tables/model.js\":\"545ad662a57c8fab\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"04a7e13b50cb4740\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"6ee710ca2574da92\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"7c2b58e24ba612dc\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"f421889700f570cc\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"0ad4e872829d4307\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"e05d8d9c681c511d\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"4ad43511030126a3\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"497bb0aad8b52054\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"70e7b82610605af0\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"ac16f596670cf124\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"d56d32cbedc30b7c\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"24f0c603c38a64ec\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"766c2b9a1a89da0a\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"2397d113c950a1b4\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"a4787f61cb1a1ec9\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"9912225c52aac27b\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"e92e44ab173fb34d\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"74b06031731056a0\",\"/knowledge-medium/src/plugins/todo/index.js\":\"7d0591be9325792c\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"63a0a9f9d3871334\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"54b13873f01f7852\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"9a1006a2765008cb\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"d99d8b9a20eaa468\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"84481c9156530dc0\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"f67f328e2fcc5285\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"78ab6cb667599c0f\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"47f37681afb12bfd\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"7e11205d1877d6b9\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"2270a4e45356fecd\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"9e4638b7de921a8b\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"0c0bed866b99278d\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"df57e4c9f00b25ec\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"7e82405ccc12e95a\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"d2ef742b741f9fac\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"330b2b569ff89cbb\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"b013a2a180136a6d\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"7ff9317ba8b4c3c3\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"f40819cbecc7f361\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"2d9aaef32b376d30\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"1b9f12eb31335704\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"4ea52a2993b18cea\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"3be93eeb3b444c83\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"fc3f38b2a091113c\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"1a55536b924d097a\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"12bf774f1dd84451\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"2b4af0c8c9d22754\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"cbf0344d4f463607\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"b2302f66a5d12063\",\"/knowledge-medium/src/registerServiceWorker.js\":\"a1b26342f892c151\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"cf0f660d4f88c95f\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"350c147c283c01a5\",\"/knowledge-medium/src/services/authStorage.js\":\"f8e2684e2f257f42\",\"/knowledge-medium/src/services/powersync.js\":\"5ddd576028c2b523\",\"/knowledge-medium/src/services/supabase.js\":\"6965b2666afbf467\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"780fc32e8ab2556e\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"5fd3f72437c80d42\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"1159e8211f0c0259\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"3ef2abf3f61ee40e\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"af7bbf6ae239eebe\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"d024c331951e463f\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"30bc80a37fdecef8\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"de9cd0581b24fe1d\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"60e0896922ece419\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"1e7c1cf2531bfbd4\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"d72f023cfe4232a3\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"5e6632988b39ef1a\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"d807f2c287875c4b\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"66982ab769b9bb1f\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"ee87324e59879770\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"c1e1e2edb8a1be5c\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"c9038ef29846be02\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"68583473c8c68c8c\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"57b2cc98787c9a02\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"1a72618515ce63e2\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"4850ee1b3f3aa702\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"03374a62c16fa570\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"0076bde92cd6a7a7\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"fb6fea98d54fefca\",\"/knowledge-medium/src/shortcuts/types.js\":\"046e26fd774a7927\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"55c86cde3dacc196\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"d5a9dcf464810af2\",\"/knowledge-medium/src/shortcuts/utils.js\":\"0921b83fd9ee7412\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"791a1b0dd21bc8e0\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"cfc70c85cbfbaed7\",\"/knowledge-medium/src/sync/byteTransform.js\":\"77bf932fa2d90d5c\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"06188f3603633566\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"a5ebb6836e8d3d94\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"bff4a99d3f347366\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"93b5e3dd9dc42e6c\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"adc717e5f917d488\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"7d49d82ed6cd97bf\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"b4c386c68389cb87\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"635e2d7dfa034912\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"ec4dc51187e7fd5a\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"5c1cf025c0f2c23a\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"a5a874277a496c6d\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"b88427d42b18d27d\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"e37f6986fd62ce58\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"bc6b6fc7a914d69d\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"cc3073bdbad20c0b\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"fa4e7ea69f37b83b\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"c4adcf4c4c2a5212\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"1a42935993c9239d\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"541efeedf7a06f30\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"a1ec64bc41dc5ef7\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"3acc9489e46e270e\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"11d91c077b5291b9\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"0845b5df844b776f\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"f593621f87ac0644\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"8ed68c7063ecd2b9\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"9358aca993cdf898\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"6a7585b663014d70\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"df93ce7a77adfd91\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"4200a96fde893927\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"d2a97dd1cec599fc\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"0fc69c25d2808cf1\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"7043c6279330d967\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"69d4b1423ae4e126\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"223daa387a64373d\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"000dda45b83ee250\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"f6692c308166952d\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"24900f4d8a4d3dce\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"721f717e71002c64\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"42026ce89b9197bb\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"c94e805452efc6a5\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"cc35477005d21331\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"2e517ba9f9266a21\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"fad8352e7cb006bc\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"268809f393945078\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"2225e14278e1d9b4\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"578844c5048aec60\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"998d5d6336cda828\",\"/knowledge-medium/src/sync/transform.js\":\"877b63cac9900eaf\",\"/knowledge-medium/src/themeBootDefaults.js\":\"a3af1e72fb5cf088\",\"/knowledge-medium/src/types.js\":\"9e68baf87b7718fb\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"a474149fa4d97eb3\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"958e4f2989b2fafe\",\"/knowledge-medium/src/utils/array.js\":\"190b2a3d99fc357b\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"82ab5279c0a097ed\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"9c5027ede1b4150e\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"955d32c9fd8349c0\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"5237b7cf4f121369\",\"/knowledge-medium/src/utils/callbackSet.js\":\"d8cd6ddcbc3c40b1\",\"/knowledge-medium/src/utils/clientId.js\":\"a372923b460a3b51\",\"/knowledge-medium/src/utils/codemirror.js\":\"a4322ae97e85684f\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"201d24cc3257c6bf\",\"/knowledge-medium/src/utils/copy.js\":\"8d98c19117dca923\",\"/knowledge-medium/src/utils/crc32.js\":\"b745ce5be72ffbeb\",\"/knowledge-medium/src/utils/dailyPage.js\":\"359e80dcbb2c8a4d\",\"/knowledge-medium/src/utils/dbForensics.js\":\"5f3899f4116345e0\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"bbaf0742c201eaf7\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"ec8beceec2571512\",\"/knowledge-medium/src/utils/dialogs.js\":\"661bda28d2e7976b\",\"/knowledge-medium/src/utils/dom.js\":\"4d370be85656f057\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"10da5e383703c5d5\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"d8e30a3050c7bd8c\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"a4d23065be995601\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"afeedd2cd767ebbd\",\"/knowledge-medium/src/utils/flipSlide.js\":\"d6ac15b3e2a06ffe\",\"/knowledge-medium/src/utils/fnv1a.js\":\"454b4a038d0fe45b\",\"/knowledge-medium/src/utils/formatBytes.js\":\"2ca69524bf9f0bfe\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"63dbae517c7b53c5\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"c8ddb36b5de1a8f7\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"1667a9ffd0c30b13\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"2e2271aca14a28bd\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"ba566651b72c4263\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"8c7c3df0f09bbdca\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"e2ebfb9189a38896\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"600c41dd24463e7e\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"3e8577abd096e2c7\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"3b5c5c865034ba6a\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"d04788afb0e2e3af\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"e618548b7ef269bf\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"e55de242d824046b\",\"/knowledge-medium/src/utils/markdownParser.js\":\"a82d5c0509b098fa\",\"/knowledge-medium/src/utils/memoize.js\":\"101d2002e9d958ed\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"48082b0de1132aef\",\"/knowledge-medium/src/utils/nameList.js\":\"d45a97546bf9d4fb\",\"/knowledge-medium/src/utils/navigation.js\":\"b709ae0f80e2a0a2\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"ad9dba191b5f0464\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"9ca9e537f8a9a80d\",\"/knowledge-medium/src/utils/panelClearance.js\":\"ff94e7ea279c59b0\",\"/knowledge-medium/src/utils/panelHistory.js\":\"c5cf5095bdda1108\",\"/knowledge-medium/src/utils/panelLanes.js\":\"5e62883fecde8e0f\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"323863e187ee3f5a\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"f2f34a31c3b87461\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"216ea43b428c30f7\",\"/knowledge-medium/src/utils/platform.js\":\"44684649065e9464\",\"/knowledge-medium/src/utils/pluralize.js\":\"16c48b0bc7c4df95\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"eccbe346894ab32a\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"0c8ac759c8ea4077\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"087e7030d9495ad4\",\"/knowledge-medium/src/utils/react.js\":\"aea1b2c8218aec6d\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"2889c2948fa3d2ff\",\"/knowledge-medium/src/utils/relativeDate.js\":\"54afbcf13ebcdfc3\",\"/knowledge-medium/src/utils/relativeTime.js\":\"c0df28bcaa3be788\",\"/knowledge-medium/src/utils/renderScope.js\":\"c5e88ecd1ef98459\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"87b2d7328a85c7d9\",\"/knowledge-medium/src/utils/routing.js\":\"b01c53709a6f3b2c\",\"/knowledge-medium/src/utils/safeMode.js\":\"247a8e5c0233abe1\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"60eed7dae0e9850b\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"cfaef0021fcda799\",\"/knowledge-medium/src/utils/selection.js\":\"020a646d5c5bded5\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"b5b05abc2fc11051\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"283e895c5ce4954e\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"c9d5ad966217bbd4\",\"/knowledge-medium/src/utils/state.js\":\"6ad61bef5588d752\",\"/knowledge-medium/src/utils/string.js\":\"184a450877ab2cb2\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"f7264becd92594db\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"1bcabafd5252868d\",\"/knowledge-medium/src/utils/toast.js\":\"a422f8aa61e62bdd\",\"/knowledge-medium/src/utils/toggleStore.js\":\"956a1a9fdb604c30\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"22a97f8bd0f38373\",\"/knowledge-medium/src/utils/userActivity.js\":\"73f728be3da67cae\",\"/knowledge-medium/src/utils/viewTransition.js\":\"a2df4981eec8cff6\",\"/knowledge-medium/src/utils/viewport.js\":\"c3d0991b66ae6110\",\"/knowledge-medium/src/utils/webLock.js\":\"8a86deeabeff9e92\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"87701e4526c2240d\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"2dd835f989184b67\",\"/knowledge-medium/src/utils/zipArchive.js\":\"6f425f15d0b7384b\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"cad5e3bd44a91b83\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"5faf202ff6a0bc01\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"1bbdab27d7183d27\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"024b364584a90c2a\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"5e6ae7e4673a6148\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"0b057de01a57485d\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"eda83977cf58645b\",\"/knowledge-medium/src/vendor/react-dom.js\":\"18bf751eff8d6f17\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"b1f4f46f72436245\",\"/knowledge-medium/src/vendor/react.js\":\"1b54e98d33c349f0\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "47ca883ffbf0-83fefbaf",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"8c05f536b0a66e4d\",\"/knowledge-medium/index.html\":\"8c05f536b0a66e4d\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"a58bda12f5404960\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-C3-MIz8R.js\":\"98609b0c3884624b\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"1ab1e941348f0e6d\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DVfQR4TJ.js\":\"52b21581d599a166\",\"/knowledge-medium/chunks/FacadeVFS-Dvp2MjTl.js\":\"85a12658389d2a55\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BG31pRuQ.js\":\"a656fdef702108b5\",\"/knowledge-medium/chunks/MemoryVFS-CvDpl4qB.js\":\"964813dd06361844\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DPU-oujm.js\":\"e234794b76b4c6b1\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BUQs8XhZ.js\":\"d6fada95ce4e2b5c\",\"/knowledge-medium/chunks/Preview-boTk1vMb.js\":\"5d599af782b7a139\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BVGfFKbR.js\":\"bba0736205f8b506\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-CFyoyrBZ.js\":\"ecfa346f65c4624d\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-kGeQwNqX.js\":\"e2a8f922e3dfa3fd\",\"/knowledge-medium/chunks/freezeExtensionImports-C1_LdFRm.js\":\"dc1020bd3fa7edec\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-B3P9ok9l.js\":\"16f0add1211848bb\",\"/knowledge-medium/chunks/react-BVF-MVEd.js\":\"5b741a87b9068ec8\",\"/knowledge-medium/chunks/react-CI1ONj9v.js\":\"7c7d86c7b7ddddcf\",\"/knowledge-medium/chunks/react-C_hGTKeD.js\":\"883b6c222cfae425\",\"/knowledge-medium/chunks/react-ClIzvm-4.js\":\"501c14dd174fb452\",\"/knowledge-medium/chunks/react-D8sfoI1T.js\":\"675d74affd485891\",\"/knowledge-medium/chunks/react-DGUTZoB0.js\":\"440966255dd3d8a1\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CCyw4isM.js\":\"6ed565aed6275f10\",\"/knowledge-medium/chunks/react-dom-server.browser.production-58hP2nuM.js\":\"9327d672a3396310\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BakjrR0e.js\":\"029a9d9e36e45582\",\"/knowledge-medium/chunks/react-zqEU59Yf.js\":\"2954fae2bef94dfd\",\"/knowledge-medium/chunks/server.browser-ftz6kFmD.js\":\"6090aba1684a91eb\",\"/knowledge-medium/chunks/textarea-DlTX2Ynv.js\":\"fa556ab729f1144a\",\"/knowledge-medium/chunks/ui-CwQWf4v_.js\":\"8352a49eef4518ac\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"0dffa2cdb8122466\",\"/knowledge-medium/src/appUpdate.js\":\"5127e65b112f0111\",\"/knowledge-medium/src/appVersion.js\":\"42b90c3949bc0de6\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"f1aaef8f1138459b\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"7cc85c3eb0910818\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"fe6a355c7b60acb5\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"f38e4b39125e1b1c\",\"/knowledge-medium/src/components/BlockComponent.js\":\"0c8ee89221d773b6\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"b35d3ac390f0cd04\",\"/knowledge-medium/src/components/BlockEditor.js\":\"c9b4be2f9595011e\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"5c89e62e1b95c639\",\"/knowledge-medium/src/components/BlockProperties.js\":\"a27a2c2c5b3fcaac\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"bd8d6042b978ce06\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"9e92bb0569e1ebc5\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"2eac3cea5d18292a\",\"/knowledge-medium/src/components/DividerHandle.js\":\"3c36c1e3d0391b9a\",\"/knowledge-medium/src/components/DraftEditor.js\":\"757548baf9949e87\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"71aadb5b22330577\",\"/knowledge-medium/src/components/GutterPill.js\":\"641b263af88f01ef\",\"/knowledge-medium/src/components/Header.js\":\"74f4e1053c61502c\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"035d3e72d690287d\",\"/knowledge-medium/src/components/Login.js\":\"462c73a66ee3c284\",\"/knowledge-medium/src/components/SourceReview.js\":\"9c08d6d4629f2b66\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"68673b6efd3a94a3\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"73484c6973f1270a\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"41d436105fe07a04\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"cbac937631291016\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"83da76f3dd2be118\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"fddfbaa22aa3b256\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"c4105e7d7bbfb98c\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"f05ff507781fce36\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"73ecf8445b1f7e0d\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"84b29a6c82ada636\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"d978d343485b9ffe\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"fa0bdcbabf949734\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"3b917513f791e459\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"dbb1a3acd9359568\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"42096dd612d34324\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"6edf7ff49a493d19\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"9c2cadcf356733b4\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"7fc26a7c8a627839\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"ac190059d6378aa3\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"7ff36076a1b59cbb\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"e5a6c621da272003\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"5108e48da8b1bd13\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"55b4964033f6c082\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"1d99a92f0497e994\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"0bfe0b721af85894\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"9805595a8f6c46f1\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"33927c1ef002b870\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"f9881d15f92a3f85\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"fe01acfe3e1617ce\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"788ae20ecfe36e0a\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"dca313b57344fe21\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"10447ec79c2b7e41\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"7d40763d52818528\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"abfc2c2dccd22479\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"ea8dc63f617e9b32\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"66efa0bf36a87806\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"d0e4f1dcab3f3858\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"ac97587cedb7e789\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"385c9996ce0ead4e\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"cb17fbb871c1946b\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"0d6069ac59e4bebf\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"e249b81e63b26ac2\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"41fd485382338a8d\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"e4488dcb02f826d5\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"27fe1be6a1d335b1\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"17bb62d81afc7064\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"f0672bab9875efb1\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"466aa22593ab421c\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"99702af3fbdedb3e\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"f4c3e29ba7a52258\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"862e4b7886caa0da\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"0b8d450bba578676\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"41be9017194e1a3a\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"7319e741aad724ec\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"defa4ee731fa770e\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"af33d726d731f9de\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"5a8ff6c86ee5a500\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"34d4ee1642072a6e\",\"/knowledge-medium/src/components/ui/button.js\":\"f2af77742aca3d39\",\"/knowledge-medium/src/components/ui/card.js\":\"0174db526749638d\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"b8690b0e8cbd131a\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"40ecb11e5a9e9a29\",\"/knowledge-medium/src/components/ui/command.js\":\"2ec892410dc4e22c\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"1fae06e79889d724\",\"/knowledge-medium/src/components/ui/dialog.js\":\"623b292a86cf6b0d\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"ff86bf37ae64e90e\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"a634fc4ce24dbe7a\",\"/knowledge-medium/src/components/ui/index.js\":\"5079832f17e17a77\",\"/knowledge-medium/src/components/ui/input.js\":\"c97b132fc002717d\",\"/knowledge-medium/src/components/ui/kbd.js\":\"eedb242aa36ae284\",\"/knowledge-medium/src/components/ui/label.js\":\"eebb7e0103188074\",\"/knowledge-medium/src/components/ui/textarea.js\":\"b78539a1a006bd03\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"fc7e85800e52e74b\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"3574294ac09a67f1\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"a3c5df39846446ab\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"660c051e1e70f8a6\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"153eef527b4a16eb\",\"/knowledge-medium/src/components/util/error.js\":\"9873802325c04ddb\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"d4a14f1811200aa0\",\"/knowledge-medium/src/components/util/suspense.js\":\"3b8726067f48ad81\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"fe80149599be60a9\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"91d7f0a358793d61\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"6501a15a163070fe\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"d5eda0b1e01d0187\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"a0909cace33f7741\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"3f5c7a945f22ff8c\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"e40f5c5aab637b92\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"a4f59b722df86020\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"962488377e2c0225\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"4fa6afa7ab02b2da\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"8501000e32252fed\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"2a336a354bca0168\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"ee5591ff80ec46b9\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"38678d32290405b2\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"109bd305fe37b9e4\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"f415a6ab2fc773d7\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"2fef48e74d28751f\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"bf79f33c2c62a1cb\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"1192cafa9c91a52b\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"0e0b218ee562574c\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"9427a485748eebfd\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"5499c18917e8836b\",\"/knowledge-medium/src/context/block.js\":\"0cd057a663ea9329\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"172a7f0fe4fc1391\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"e3f358f69d18025d\",\"/knowledge-medium/src/context/repo.js\":\"e08508bbb71a803b\",\"/knowledge-medium/src/data/aliasClaim.js\":\"af9b10e522ddbcc0\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"4f69d56546b73afd\",\"/knowledge-medium/src/data/api/blockData.js\":\"b24ce0f2ce3be2c5\",\"/knowledge-medium/src/data/api/blockType.js\":\"25eaa7f23f6a1cc1\",\"/knowledge-medium/src/data/api/changeScope.js\":\"9a8b08581f00691f\",\"/knowledge-medium/src/data/api/codecs.js\":\"e004fc143ae10ea2\",\"/knowledge-medium/src/data/api/derivedData.js\":\"9057a661d3051411\",\"/knowledge-medium/src/data/api/errors.js\":\"28b81eba3c5bc86b\",\"/knowledge-medium/src/data/api/events.js\":\"f67c9d057afbd294\",\"/knowledge-medium/src/data/api/handle.js\":\"9ed252b88108915f\",\"/knowledge-medium/src/data/api/index.js\":\"08ebf78ff48c1046\",\"/knowledge-medium/src/data/api/mutator.js\":\"23cec36e15a81fe4\",\"/knowledge-medium/src/data/api/processor.js\":\"73ecf363e213ef6c\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"0c5f67a63156651f\",\"/knowledge-medium/src/data/api/query.js\":\"a6ccd8c850c01a03\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"56aa76d315852a5d\",\"/knowledge-medium/src/data/api/schema.js\":\"9ed252b88108915f\",\"/knowledge-medium/src/data/api/tx.js\":\"9ed252b88108915f\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"a1f85a8fc64b8851\",\"/knowledge-medium/src/data/api/user.js\":\"4f59848dba74715e\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"98e4174d57cf1e84\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"cf0a9fd97a6e906d\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"833bc12d96f8aa82\",\"/knowledge-medium/src/data/block.js\":\"325662bf3b873c32\",\"/knowledge-medium/src/data/blockCache.js\":\"92a2b483febc2a69\",\"/knowledge-medium/src/data/blockId.js\":\"e19872df63ae0c8d\",\"/knowledge-medium/src/data/blockLiveness.js\":\"b4db2c8bcbf8929d\",\"/knowledge-medium/src/data/blockMerge.js\":\"8df8041d3d42b66a\",\"/knowledge-medium/src/data/blockSchema.js\":\"380c694c2be4ff45\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"efb391cd3ac73f1a\",\"/knowledge-medium/src/data/blockTypes.js\":\"a1711149f37b41c4\",\"/knowledge-medium/src/data/childrenView.js\":\"b830ed38ee09d35e\",\"/knowledge-medium/src/data/clientContext.js\":\"d89ce6d46909e909\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"99ffe8cdc5751990\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"4d1575aeb307ea22\",\"/knowledge-medium/src/data/derivedIds.js\":\"08000a8aa7aa4657\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"e621361e75cd31c3\",\"/knowledge-medium/src/data/facetBridge.js\":\"4e2d2ff13ef5bcb9\",\"/knowledge-medium/src/data/facets.js\":\"6c95b2cff6afb653\",\"/knowledge-medium/src/data/globalState.js\":\"f23769e48fc67c94\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"ef81484e943abb89\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"1ca43a563bbd11b8\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"2081b821667bf73a\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"838beee025809ead\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"b8230e099ea2bbb0\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"7fa4450985463893\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"e0880ea9d160c4e9\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"b8588fab4795e0a3\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"34e87b394a9a69af\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"37a8599e1585eca6\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"8f04133f8b7d4358\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"f8f85b4a4960964e\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"165cf268c6117341\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"636aa1cdd86478dc\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"fca813a07022da19\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"822e704b1def2135\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"8052f203cb8f0e0b\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"74b0e7c4927f0ba2\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"654d0a6ce9a3a9d0\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"6cf62d553b60d552\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"42306c6d4fbc95b5\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"72d578adf6f17971\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"7c6288f4f5abbfce\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"680c25879f7a6f09\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"413d69983c306497\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"a94cc59ecd2b0955\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"cfc42fe923347cb2\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"46df4c5c101d7ac1\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"9e424674077b96ea\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"7cd858fd9cae6e0a\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"122ca6233d500958\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"6f6a1941ec06046e\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"b4b2e7836bdf5694\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"d45ab18f382a7441\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"f373282ce52882ee\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"cc73c74c1d0e9149\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"e95e08630bf5d03b\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"97a64673f7623aed\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"dbd723f44cc5629a\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"8e3fc34f85c183bf\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"07e70ab3566f2e31\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"a2bd6879afe0e505\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"a7ee5a4074fbe502\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"c63e7273b1f8781a\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"fed97791c07efb8c\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"13277f52f23aa562\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"dfaacfa4d5ad6a4e\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"482f768674f6f0d6\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"001ff9744ed3075a\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"89d6de2e17d27751\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"294c6d8073fb4d4a\",\"/knowledge-medium/src/data/invalidation.js\":\"6ff197ffb10ea244\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"8da5e164b92330ce\",\"/knowledge-medium/src/data/kernelPage.js\":\"2feabf98b12bd66d\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"f1b60c592dfc91e1\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"380c2381c4562c00\",\"/knowledge-medium/src/data/localDbStorage.js\":\"f116f93429ffeeac\",\"/knowledge-medium/src/data/localDbVfs.js\":\"b23a8b7719c6e201\",\"/knowledge-medium/src/data/localSchema.js\":\"1c73785867fe7398\",\"/knowledge-medium/src/data/maintenance.js\":\"8d801530f49c2aab\",\"/knowledge-medium/src/data/mergeProperties.js\":\"aec38dddd0058047\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"6f2d3f24513a37e5\",\"/knowledge-medium/src/data/migrationsPage.js\":\"eb08e7b2bef82f30\",\"/knowledge-medium/src/data/mutators.js\":\"be003739623d409a\",\"/knowledge-medium/src/data/orderKey.js\":\"d25bf2e6ab655f9a\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"2a936093ce347fca\",\"/knowledge-medium/src/data/outlineSurface.js\":\"328724b602c9a15b\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"2a28d1832d18dbc7\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"a3089ef72406ec27\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"62579527eb443008\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"d45203487e235a64\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"7cb7b4cbeb22e885\",\"/knowledge-medium/src/data/properties.js\":\"73ea51a84b490a9c\",\"/knowledge-medium/src/data/propertiesPage.js\":\"9aa7067dbb1fd31f\",\"/knowledge-medium/src/data/propertyChildren.js\":\"7b0c84dd83f8b60e\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"3fc03847984d04e4\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"f68c4c7f9faef677\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"24ab2d7e032d03c9\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"e23a849ffc61220e\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"ef893dec25b364a2\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"b8cee0f0977a6ff2\",\"/knowledge-medium/src/data/propertySeeds.js\":\"5071894cdebb32ca\",\"/knowledge-medium/src/data/recentsPage.js\":\"ed5221de553da351\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"e280917fc9fee78f\",\"/knowledge-medium/src/data/referenceBlock.js\":\"4425e59a4075651d\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"3a07098da632c2e9\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"7ae845689df08995\",\"/knowledge-medium/src/data/repo.js\":\"a8373daaa8364f7f\",\"/knowledge-medium/src/data/repoProvider.js\":\"450478935b0978b7\",\"/knowledge-medium/src/data/rowProperty.js\":\"14a0c7fc350fdb9a\",\"/knowledge-medium/src/data/searchFilter.js\":\"0502eece6a3ca0a6\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"0de41694787ba676\",\"/knowledge-medium/src/data/stateBlocks.js\":\"b2b0e9689b3a8ccc\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"e2cbaf79d1a65d39\",\"/knowledge-medium/src/data/structuralInsert.js\":\"13a133e433532d1d\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"9518f86d32cbee69\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"e36c5431d8a03105\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"e711cde229627c6d\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"139452365efa7aa2\",\"/knowledge-medium/src/data/targets.js\":\"baa0ad5952e3c72e\",\"/knowledge-medium/src/data/typeColors.js\":\"8688406b51fd1eb7\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"3030f38bb586303d\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"fbd7562bfbca3e06\",\"/knowledge-medium/src/data/typeExtraction.js\":\"2b595bfd2ed7adbb\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"f994ecba5667ea3b\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"3110b112fe6c4d6c\",\"/knowledge-medium/src/data/typeSeeds.js\":\"af41ac6a90f195c9\",\"/knowledge-medium/src/data/typeTagger.js\":\"8676a0bb6f0ed4ef\",\"/knowledge-medium/src/data/typedRecords.js\":\"a7c6b9133c4f5552\",\"/knowledge-medium/src/data/typesPage.js\":\"8eb6595607087ea9\",\"/knowledge-medium/src/data/userPrefs.js\":\"a52e5dbdded8f8d5\",\"/knowledge-medium/src/data/userSchemasService.js\":\"95414d714c55e8ea\",\"/knowledge-medium/src/data/userTypesService.js\":\"0ef533b5f9969ef0\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"d490c69f351c84c0\",\"/knowledge-medium/src/data/visibleChildren.js\":\"129a24f00a2fc8b2\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"7d6080849a004e04\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"2588981d7174b275\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"b8c545cd110e17b6\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"8cb9ec4ccf4d899b\",\"/knowledge-medium/src/data/workspaces.js\":\"2f1b721d9c4c5423\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"1564ec0119ba282f\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"30063f8927f45ffa\",\"/knowledge-medium/src/editor/atTrigger.js\":\"1d7dda1b234005f8\",\"/knowledge-medium/src/editor/autocomplete.js\":\"eaf832ce31811e41\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"51ae684b81e47002\",\"/knowledge-medium/src/editor/contentFlush.js\":\"354377871643f343\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"c072407d0b12e45e\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"4178501550e3abd0\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"12fc1c840ed0a0a8\",\"/knowledge-medium/src/editor/insertImage.js\":\"f8dbfc79ca1b65e2\",\"/knowledge-medium/src/editor/openReference.js\":\"cffe45f91bdfb20b\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"7ba0ea4da16f97c5\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"faf2e03f41f39383\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"f0b63d51ecdabc38\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"2b9c3312379342b7\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"666b3e7df19b45a7\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"11921ccbc45efec4\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"8aecb453c1df80cb\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"e8756d153f30ed03\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"818f6fc2f78b1524\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"03695e334ede7480\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"6c97d30c9f8ab335\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"344c59a07c40006c\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"d7349b1d2ef46375\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"fdc5d9d9cbba0843\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"1a9340f6a0f8e0d2\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"461dcba85bb4c7b5\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"e30526e8845a1029\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"ee7bc3f5b929b48a\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"3fa21b713ba9c270\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"a04fa8e103d85244\",\"/knowledge-medium/src/extensions/core.js\":\"4a04704dc0d244f4\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"9f5b01d9db746278\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"d122f88452c6c52a\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"5d0de67e962b3a0c\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"904b6d51d71835be\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"1a73582eea036abf\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"78ae54a34e0f29e8\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"bad652849810aec5\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"db412356ceedc0e1\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"9b5bcc2ac14d9cab\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"9ca92a5dad157b3c\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"49d1ce09d30ff5f5\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"168aeb1794c47482\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"576d9f8fdc3135ea\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"ee26c99881d5b851\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"d8b6b6ea15c32e79\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"0975fb985d219b7d\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"63942a9a1c1fa66d\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"bcad1a262ba4cbbf\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"0627ed704d174edc\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"78394acb304cef67\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"ab2fb8c6b16d84f0\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"ba66ecd3fc530e34\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"2c65218de480f67f\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"7e1d37d7cd0a2354\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"9f8695ffb6fff8d3\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"1d128391b3243094\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"8838789b1d6c3542\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"1113dde9428609df\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"72c0e0af29dcda9c\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"63440feecb4eefba\",\"/knowledge-medium/src/facets/facet.js\":\"1294930f11811365\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"af56ec656dd35cd7\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"ec3f1edd4ba9981f\",\"/knowledge-medium/src/facets/togglable.js\":\"78f6239baf5955f5\",\"/knowledge-medium/src/facets/variantFacet.js\":\"3ace08585b624c2e\",\"/knowledge-medium/src/facets/verbFacet.js\":\"81a7f58db37fb1ee\",\"/knowledge-medium/src/hooks/block.js\":\"dd0c1f09f8bf2d51\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"57e0258ea2452ff5\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"523cf2d1081759db\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"717c5a5f6e498d79\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"96e34b8999e0d47b\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"f1521610ca7f9990\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"c2009a25c8ebb480\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"0777146ee5394b96\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"b71db9fe48abe907\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"2b656339522b7b61\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"22593d29af3504bd\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"20d193255753bc60\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"2ae165b17d08cda7\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"5b58ae2429df01b5\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"8dd3c772def21322\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"c2a33376bf38650e\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"e456c01c49c15b69\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"f9df89dfb1b5f8a4\",\"/knowledge-medium/src/lib/utils.js\":\"2048dfc25bb53152\",\"/knowledge-medium/src/main.js\":\"aa96da1bbc71de09\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"c05eb84f8a6b44a5\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"d74dbca63062feab\",\"/knowledge-medium/src/markdown/context.js\":\"934b83db3110fe15\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"89ee429cee5c7373\",\"/knowledge-medium/src/markdown/extensions.js\":\"5d77e372931127ca\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"61768f999286091a\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"d90bd5ac6541eaad\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"6378a4ca39609f42\",\"/knowledge-medium/src/minimal-editor.js\":\"212b87d66d5ae253\",\"/knowledge-medium/src/paste/armedCut.js\":\"54fe67cf786725ab\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"52b2db22e9d82cff\",\"/knowledge-medium/src/paste/clipboard.js\":\"d9a9df901a0ff4f9\",\"/knowledge-medium/src/paste/decision.js\":\"d557eb95a6f7cb6e\",\"/knowledge-medium/src/paste/operations.js\":\"96547f31eb6e5eae\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"e0a4f80f341cb55e\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"81e5f316f5b855df\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"998846dfd14ee40b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"4d11ddaa6a5ba2ae\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"ac3e75a4a8a88127\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"da319b490ffe2143\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"7a102305bb540b54\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"35a349d8bf6a1791\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"e5de2f6122aa2f86\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"8f66c35eea81375d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"c57762e5f415d360\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"7f3756182308869e\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"420fc7da33746096\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"801656cdf97219c9\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"e2b2a8961fcbfce0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"2b375c84fe351a94\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"ef2f4b00e90131d1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"9844cbc4ce71bf2c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"878124b3965422ab\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"0dfa1690da3af9b2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"5ddab84de2d4744b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"8447e945e1fb3b11\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"dc19ece109702f8b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"d08ec7e71d1fedc3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"16c55363058c22da\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"e3c8f9b7ca97a977\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"2a0d1dd2bc36bf2f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"6f49fe20fe019a71\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"8f882bcafd922b4f\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"268407ff0f404c48\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"7890e2388bebdb7a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"5558abce33d816cd\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"1acd8d4591923de2\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"ce5ac33939308449\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"09f2317a69777c0c\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"97641eeb0525c920\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"b1dbd5593253bf19\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"a7639cfb88295534\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"be6113e1512e7f30\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"66457c1c697419ac\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"9da68b4be6de96f8\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"e81acaba6461b052\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"a6a0b1b1b1e0ae7f\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"4a5a4288a5d01342\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"5def3414eb37cb36\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"0aad33a3f91a2332\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"9c84506008289943\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"111dc2a94b558d74\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"fd29dc1946fcc921\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"376411508c9f9a31\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"d56d3301da8ad233\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"44ff29d728079904\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"fec1fee721445f5e\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"35753be6e8ade415\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"50261bc543e58667\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"d5af9da19d0a8a6d\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"ce1f2f279f512241\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"94cda237b50ffd70\",\"/knowledge-medium/src/plugins/alias/index.js\":\"f8d527c0675d9f20\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"578c38640c41b8e4\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"fdf720f7beed898c\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"432014bae43b989d\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"9dc6a2c876cfc3d6\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"72c0dbe4d74623e0\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"29c573456bf28eaf\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"f756dba2fea945cd\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"a730541cbc0fb467\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"148ecb59cc2e09ed\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"1ff226afa083b95d\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"8faf80f64a664284\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"ea46b65f45875ec2\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"298d490c12b6d81b\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"39113058cada624d\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"5e2132a6ff135473\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"ad736d10e5746a20\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"154e3213441ab0f1\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"f88503505ccbd1e9\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"8d21f4a3ef8f94cd\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"5335f077f32f8868\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"8f891e7aa29a5e07\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"90d4c813db02f8aa\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"f2dc410248caf66b\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"00800cf6aa681ad6\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"76f6c9e923babb4f\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"98e59ccbb53fe8dc\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"74ef500011378d1d\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"1c04f286bfcd1ad6\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"2ee07998e9ff8eb5\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"16e35f3f7952b83a\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"3308cc688bb2e736\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"d251b52b7e3c2e26\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"2126bb5086b32dc6\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"33d247929004189b\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"9be6db30dc260d7d\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"0cbef7d2196ed5ad\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"74c7ab47771a8ec7\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"7dc457ad40eda391\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"bdaa10ff24bb6961\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"db783097acc58997\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"de353ccc0da9bce0\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"5d37b1c91d345372\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"88d6b8783e5e004f\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"95146dfff297d0cf\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"b575b472a3954d2e\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"828dc6edfe94db27\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"64a7c7870fd6f1aa\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"20252b6654e634d2\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"2190ab32e746b808\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"8818ffe5e0c3dff2\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"77d3b274f577f19f\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"1b6685b8fb94df03\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"22f68d89afdbb696\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"06d70dcb20a19469\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"e7daf6ad4d40599c\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"d5215235dad347d6\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"0cc72b880a69f682\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"953b99a66685a930\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"6c9be86c594129c0\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"93cfcbfb3cfd4786\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"81335b32718a3f79\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"46b3c7801412a927\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"4f4e45610df18c68\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"26138c59bc8a93aa\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"1984335d007992e4\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"52bbc018866a4616\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"0dbe8b3a1c8a54a8\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"49d013a214d302c4\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"6da9e29510a778e6\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"0791f82541b6f327\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"ac8e3ce4de580d16\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"77bbb33b4f2bfc92\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"b9d8c3365086b042\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"a39480f0706c871b\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"a7e8350174917dc1\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"95ec282b3abd43ee\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"81f16abb35f30d0d\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"4de539d1e35448a0\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"7e9d3faba946c886\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"b64b642ce69bdbdf\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"36aa7fa3f0af9eea\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"a37a6b18b8b2f0ca\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"fbad2400b054e64a\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"6433f18652859d40\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"ea1d1ef5bbcef9c8\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"27249c43191c6bb5\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"2b0a27c0e5614f08\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"7745e9bc531c39f7\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"a8acd5d4464c91c8\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"735956a8928cd485\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"d62426d581425e87\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"c86d1666c7429cb0\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"262d48f279b8f19c\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"d0ed5cbf2bb73d24\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"33aa87b01814875d\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"7e27946a0c100d0d\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"f261893dc094de0a\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"3aecda7dbb249c4f\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"370fd99d744856c0\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"097bc8ceb6166dce\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"dfada7aeafe7c9b8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"a2bdee05213fc7f5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"8b877dbf8aea31b3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"242d48fc4a0494b0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"517031a796eff935\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"10b937ef82c42b98\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"36afa8de186a725a\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"25714f01f415cc8f\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"6bc1930d8a5a4e97\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"7ff3bcf7c9e660c3\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"702e1f0f7f8d1cc3\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"0c1b4d4230d673ba\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"4b73a4d38489fd83\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"4504159c4934a282\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"0aa0d4ad8aa69563\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e7e47383629b5b3c\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"736190d45d28ad88\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"8c874f5c7989a0b8\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"075860706c66ea2d\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"da062ead76bc6155\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"ed10bdbc96dea0b8\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"0136b5832c1e0459\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"2acfdd87fde1e02b\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"9e3d163880b1bbbf\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"c27bf179753579f8\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"fdf8aac0d4c472e3\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"1a9be1041fb5cfa7\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"93ba4f40ce1a6ffa\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"587680f26f8310b8\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"5f9d8d122545357a\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"efc405710db03c6d\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"2b6a0466035a2b75\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"f74ab5be356d880a\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"d09442066dc1846d\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"a4c169d90ef705a9\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"b59301f2172c29f7\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"e6ef169b535f46fa\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"f37f03e3f55472ae\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"a18db37debba36e8\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"6b3391727d127407\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"29be107c12eb1a9d\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"52bb22dcd2646ee2\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"e2f49190db2fd034\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"50e1066a1b3a5259\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"230fc77378d864fc\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"da968cc813e729b8\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"ac07702034b79ee6\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"30d7dc691588aeff\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"c9594af6566e648b\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"aaabfbfeb9df81ff\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"cd8440dc71657551\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"c183c6e7a69cd889\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"350d2589a25d1ae3\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"0c4a5bd9a71501c3\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"813e65a70972a5e2\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"ab94a22c685f32b0\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"c9b96b83e6b62e93\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"97bda3904eab96c5\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"d20fe92c385038c0\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"16aa3c202341cc71\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"8cdb33b4cc6a9a21\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"ce52da6c10c4589f\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"fc17a1682e05df60\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"9858169d2030a9a5\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"b8a3f83e4f6d9565\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"a401d515f2f1639c\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"5a89386cec820b88\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"fafd5a59155c1f18\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"e0048d6e67114053\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"f1e370f301dbcf11\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"9563303a9e5612fc\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"0d90d0fc382824d2\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"155d4aede7855409\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"8ecc40267cbc9fbb\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"ee89f907cb1d3ad4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"74863123a168c20e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"72f435cf5d1e4b0b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"1a0b9e7259a6d5e1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"253edeb4b00a9df9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"66a4a2b604893367\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"c90aae7114dfd91f\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"97144188d788e03d\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"9f400217775ce5c9\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"a6210767f9a05435\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"387b82f436c49458\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"bc131c843f8da69c\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"821c6e00bde17064\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"20965cb418dde469\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"50523fde6069efc2\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"9dc5ce492103bc8c\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"bea3cd143b652495\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"62e03ca58321119f\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"e55302e9a07410e1\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"76d28732ce2138e3\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"1c5cf3b678ce2b79\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"8972658719fc171e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"9dbb00f004f3de49\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"55d1cfe303aa06c9\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"8d9770e501598c80\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"edf5e5f425290c0f\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"02986c0f30de4e30\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"d5aaab306da12250\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"a8bf607c24f75fd9\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"3d220d2eca5244f1\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"5bfe74439e4c9c88\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"52d1024a772c9128\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"abbe507fd8fc5cb3\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"1b84a4ad92ed28c6\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"6f291b588bfb4efa\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"6070a05b2c22b2d4\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"c5f1ceec46b2e797\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"954c4097ff343e79\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"33adaca85884a414\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"f52d10fc67690567\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"84a0412473b296a1\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"3f3419257509803f\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"3d2f22f2181308b0\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"9baa5b2bd141904b\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"67aaa7281f060c5d\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"edd95049ac21e0ff\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"468c037b03786ac7\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"b2588442b59c3ddf\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"fda3b51763efd714\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"36f0dbd8058ef82e\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"21e33076e21f7172\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"f520ea23b27a89a3\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"2bcc64fdf12b75d9\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"20f07cc49b37d3c5\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"961913f1967dc403\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"be969158676fddb4\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"7dcd9aa34fc8f392\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"8ab8c81344d12db5\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"83625e9c2d2f103e\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"3217f46cb8b57d06\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"3893492e4f107d39\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"44ecde31a92ff197\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"56cc9b8ef2185aff\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"b86c775b1705a539\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"e8921ba59afd7bbf\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"24a23526b0e27b2e\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"9b7ffb59153f16f0\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"9db6b78ea23cefe5\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"fa0f55cd56407fde\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"67472cc16ab2b4f1\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"3fd932adcdba8653\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"2f3973accc8e2d8d\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"952c339d45956239\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"1edfe1ec0bb18c72\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"67c69e1e1159ec7d\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"91529e64e7339c6a\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"0bddd8df28fbad45\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"4d8f7bfd6ba682c8\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"fa0375653d27e3ab\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"da41d2f767aedda9\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"3897437cb812d29a\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"db76cac464b69352\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"b19ba0f9c4cc9b59\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"747a9446f8423cc2\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"5b74e58aebd5e259\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"7467c8c17adc5c74\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"620443a001386e58\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"b7277db575f5f878\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"81ae777d4a38159d\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"e030c050ce973bae\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"25344c9563fb6cbb\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"f4abe369e6c6415f\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"bcce107e43c973eb\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"a495808662a103b6\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"515df61513edf51a\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"ae0930006fc35146\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"88eefbe3ccf8fe64\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"92896ff536b739c5\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"3b0a20fe023c6455\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"9dc6b814710f2cc8\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"a0facab2557a058e\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"4994a841f794fedc\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"e482bed13aadd78a\",\"/knowledge-medium/src/plugins/geo/index.js\":\"e5b3197c16cb9d66\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"6e86eea69f5a6374\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"e77e20f4e8d3ffca\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"7a7b1e4399bd9078\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"a195e2657fbd85cf\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"a078d10ce287e768\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"159304debb93fce8\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"9a14a050c40ffd88\",\"/knowledge-medium/src/plugins/geo/query.js\":\"41aab51a93436e6f\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"653b14c87cf177c4\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"036d1e29bf875665\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ea0a2e078800f804\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"6cb5e7c70c011397\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"19f50aa3d8ee93f7\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"071e2e8804b78482\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"01bb42e6f540df86\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"31d53dbb34c817e1\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"dc97cb2fdf9fd04f\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d2c2067f22434ff8\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"1fd0a38a05a370b1\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"15432da41432c7e3\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b0117c5c491cafaa\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"fc9a1fdba9903246\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"4a6073f074bc46af\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"7041346d70153a0f\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"22c305efcc48d565\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"45987d41ecc9f395\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"c8c9c7cd70e46463\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"b74f54b6b0d2d7fe\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"38170e9697994166\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"f0b7d13bac283b60\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"f1d368a7826076e9\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"da7c76a583e87f30\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"7779ab8ff6cb21f5\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"660571e81ff9434f\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"6a81c1854d1b3010\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"62237064c5441da5\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"84a1e32314bc8c8e\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"a4edbf8fc9be9534\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"997945dcc224fb20\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"414110292379d95c\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"6aca35ac6499be3c\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"85e585c2360c3f78\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"a92f2160e5359ea1\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"cdaf20d3eee50560\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"2a2cafd6753bf627\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"5ac0f14c853bd543\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"48693b05fcc74220\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"41f1fbb3db7b15fb\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"dce5d61a42dc9df5\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"e608b7acaf815521\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"50387235a7b25bef\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"e9e9a72fb689e988\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"10dcba39e4fab78b\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"9c2c197ea4eecef3\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"329a935946111fcf\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"4bf4d719303b958c\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"7b71949df944724c\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"b05bd502ac6f3141\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"22cab1cfd8c783bf\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"04425966b0dae4c6\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"a7713ccaf950ab28\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"a36025285e6369f1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"0c3b16282daec9f0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"7f8b5745e034ae0c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"57d57753a2c3ca6a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"29a38dfc94a23f09\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"f4fcd32d1fe1ba04\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"25cd2f85c195eebf\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"754eaeec78f14173\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"5ba9780f18a72a96\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"e26fd1cad148279b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"a26b9256eddd3b0e\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"daeebc5498819170\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"1b4fa5550ed94660\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"77391d06e1fb4304\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"f10ff759afa7ea4c\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"bbbfe47b7b6f9521\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"a6c31fe41f0946aa\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"5fc338149f73ecd7\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"00bf90071b43bfb1\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"d29eecd369f0fa5d\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"80bd5eeb72705468\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"711978bc07441546\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"c1d755af52792216\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"9b37168da14f966a\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"de105aeb0e076173\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"9f2ee439240c0ed9\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"bf0787196ae429f5\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"10909a821d1eb602\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"f766f42ba18707f1\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"8d9e9dddbc0206d8\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"79f385a71d91422a\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"65bc4c2b2c3577f1\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"e8eb18f5c5a5e5d2\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"7bd6ab0aa50d12ae\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"c97a35230cecffe4\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"1b98e952d8128a1b\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"528cd343191bd74d\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"1e0ab2be563e7881\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"e2abbd6cb55ca0e4\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"6f941d7632a41583\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"46cbbb724e63df9f\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"c8206548227c71c9\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"183aaa75ebe173c2\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"692db1ac3cc7fac1\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"e58782f5aa9e216f\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"51e70f713aacd036\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"802e59c1388dfec4\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"0476e0becbaa68af\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"3c381f372a972448\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"9090b43568f7fbfa\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"7bd70cab22e8f8ba\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"9768b6fb9725a0c6\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"d3bb21a2d3bbb886\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"3796c11c4a364d38\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"e4b583a7805ff03e\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"8ccbc97bb00073df\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"a494f2fca25b8255\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"4e47ece9ef47d408\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"1ec587bcbec3c452\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"edcb958baec3dfd3\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"e7dffa90cd87bc79\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"1043ab76c90e7f7c\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"c3be5973659318a5\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"a838cc159b1d3181\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"47b4ebaebc3a45ee\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"f2341c5ccd7a01e4\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"870c352378b4d3e6\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"520a804280fdd690\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"dd5277b83b017be9\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"21726ecb6aa57d2d\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"e7fcf6507a050689\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"bfa9f555db3b398f\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"a377cd013a2d33bd\",\"/knowledge-medium/src/plugins/recents/index.js\":\"901613298548edb0\",\"/knowledge-medium/src/plugins/recents/target.js\":\"0663b690730552cb\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"a92482d6bd62d631\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"c54ee964ab3d5ee7\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"bc2e0d3134e15eed\",\"/knowledge-medium/src/plugins/references/index.js\":\"1e6fece01898c7cc\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"664b13e34805ff89\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"e799ac37a326bee0\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"ee9496b7ecceb49d\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"d533020a05d7c45e\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"d8b8a8db37ca658f\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"f2596dfde8fc7783\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"e9a5eeadafb581b8\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"e2a143ce0957931e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"43e03123026a7a86\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"4f9dc5835783932c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"c4edc7744bef6346\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"3b46c922b3d7ca0d\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"c081cac343e98f9b\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"d3c24cac630ca0f5\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"0fb7679ed3b8bae9\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"08976dce3a9f705d\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"71e628ecf94854cb\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"2aee2be8e4e498d5\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"3393b7e935988187\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"38ab7a9ccbb9aa75\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"019c5162d66e2752\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d0f751bfa12cad81\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"cead864a05abdf10\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"fb553e7680332e28\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"f83c0f2f050e96c5\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"d9df34000e6ef7c2\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"d9bc27070f69e848\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"a2012d2e8a293eae\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"178a1edeaecaa60b\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"b1f27a60560d713f\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"7b628082d2b56755\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"1785f9b08e4109cf\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"8ecd6d75a77a9fc9\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"0d2617b87362e833\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"3017964180bdd50d\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"d1e290c7a4f18a7b\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"2b29ed8d17cb19d2\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"fe6ce18a97f798f3\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"053d99eebe2df8ba\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"ff590baae2163e19\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"b90b52ac97abaf8f\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"7eba5f9ebdc0ce22\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"4e25c0b9169fe600\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"6db1df2ddd42a894\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"d5ca5dd4700a5d0a\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"5a82a2cccfac7801\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"28e8f4085e6f8cd8\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"3556ff0aab3bbac6\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"1e8127acb325e30f\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"5c99d94a6b0a31ef\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"0a4eec2440514633\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"ab46c3f8d3545400\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"772fee67f881935b\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"1bb987d45e9b05a0\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"41f588684a7ccc64\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"ae95c67015820741\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"947116e10fd81e5e\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"6012239dda6b2ce0\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"fb17fa14b30579d8\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f2078cbfe66eea11\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"5e613e91f8dc16a0\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"5366f9bb355311f7\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"91f5e565dd41d3ed\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"a5feaa9f23561f71\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"7b3bf47e8cc4e473\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"3e91b793d92c464e\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"8d2b9558958c47eb\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"69c801a7c073e246\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"0b25c6b25d2a2fd7\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"31de48b6fd6d5ba7\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"96575c73aea40c45\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"f6400347413720a8\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"8617abc335d7bdf4\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"12617a18e3eddb51\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"1ffc85b32b42c294\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"25900e8e8ec32400\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"3778d74be7301421\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"540fcffc64e98335\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"b7134e5a22f83cca\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"71fdd49218cbf6d0\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"eb9278c92131ad17\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"a7a88a27dfb3325d\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"44c8e2b46acac39e\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"ee236dc5d5df2989\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"0e63a0bb4cfd49cc\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"b6c969fc6c041f2d\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"3182b6c361dca906\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"6349b2d28e1948ba\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"715afedae029fda7\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"c46d34401b31bd0f\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"ed11801194e1f6c4\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"e65709cb85fcfc9d\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"de4b34698eb9da5a\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"9f70b3e68582aba4\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"0c40e047a3ac7328\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"4dc734a3c8233d4f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"efe243aeca9d92e3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"c53a8cd03006513f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"eec48998dac6771d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"df92a4679fa66f58\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"9bde93e83c99918f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"2f1e0b9bccffc644\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"cc12ad0c821a06b4\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"bc18a73e44d6826e\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"ff162accbeb11e23\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"6bf48e46d7d32870\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"df4fe8d952e5a720\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"35e50fd95ef87a1f\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"fd790c6f2d6d4d67\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"8849da4a18547f9b\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"dac72ea5321e6df4\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"e46501219ff4b35c\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"d750f22fadd392e4\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"109bf04e5d1e4d06\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"8442718da0947a74\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"64bd168a9e5dab4d\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"460797d9f2713d62\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"aae8c6148885a1c1\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"854738b523422c24\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"0e686db1cbb4c91e\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"f00a03e9debb443b\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"8ee27c388d4470f4\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"a99409d630395fd9\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"ed41e59333fa5608\",\"/knowledge-medium/src/plugins/tables/index.js\":\"c853bcee427a0f57\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"b9c32b9794492968\",\"/knowledge-medium/src/plugins/tables/model.js\":\"c94431879ad61f86\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"b2dd2b80428e23e9\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"dfabb3d9d3d8f82b\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"03b126bbdb018e17\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"cb8defa001229760\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"8513d60933834002\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"057d0e2353cd767d\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"bc14476f2e250e9d\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"89cb1879c28f9544\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"3d5a2cf9d8dd94e9\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"be56f81c3c49ff3c\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"c6094f3df390b4dd\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"43042693e4a46e99\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"d1183a9704a70ead\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"0066a87c816c5b44\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"7bfb68e903eac4e1\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"442f964e6889a19b\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"05e727e7b1f20f33\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"4153301aa56eba9c\",\"/knowledge-medium/src/plugins/todo/index.js\":\"35d3d8a07767afff\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"9948f1e65d12edb2\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"3bc211525ec25fd2\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"de26760b605f3c73\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"edd86bde280d6460\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"d8fa15585960c255\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"cf160ffccd6be1ed\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"36e687ab370f7bc0\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"40b05c0dcfc88d7d\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"f9986cd1f88e784b\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"ebc4abf5ccc99a4e\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"796f40f930f10b5d\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"14ade24b9ae0226a\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"9d06ccb0969bb3cb\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"a5bcad15a1dd1375\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"26c82e8c8dd78faf\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"e00ebf0e1e859dee\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"0995184f255c3fd6\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"0fbf123ea7321486\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"663af791470a84e2\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"7d513f1a309500f1\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"871e12075f427d48\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"3424b1fc265c2b34\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"06e455b8ee7eb58b\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"fbbd985f563d2414\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"1bfc7a96a17937cd\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"cfe153b769bd1ee2\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"aaee6a054f7af64e\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"3aadada19bc0c0d1\",\"/knowledge-medium/src/registerServiceWorker.js\":\"72a1d8d7ebdaf6cd\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"eb8626eee8b7e6c0\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"c8296ea085392eef\",\"/knowledge-medium/src/services/authStorage.js\":\"70742b7a04cc4897\",\"/knowledge-medium/src/services/powersync.js\":\"223b96a5330da956\",\"/knowledge-medium/src/services/supabase.js\":\"f88151b12c6c0ac3\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"953b62fcdf853a82\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"fd8c13b403b35a7b\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"3b5fd29ab9fa7944\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"e2569f43234bd8aa\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"a44bb37d83f544f8\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"6e16a398ceec5f8e\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"305e9b6303e1a6bc\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"61c929af819c7bdd\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"81c861b5007a9a9a\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"fd3576d85fb0ed99\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"647df50c3b04c1af\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"4315fe3a2ee93f63\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"92cabcc1c4f52aef\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"2cf911ad88608f62\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"12114fdea1711a24\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"076ed2a848421198\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"35de6caee5adb8e5\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"567dadb2061ef67a\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"7e83052b716e12e9\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"bb145da7d19fd063\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"df55301e380ea413\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"0b357e67e1ee1e92\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"736a7de8356d7e0a\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"e2bbbebd01bffe8e\",\"/knowledge-medium/src/shortcuts/types.js\":\"b869b39b722504ee\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"000c47ab56eb70eb\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"812047d2e19124c7\",\"/knowledge-medium/src/shortcuts/utils.js\":\"1344fca70c487ece\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"37688cad85f43203\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"b586e8a3db82ff27\",\"/knowledge-medium/src/sync/byteTransform.js\":\"abdf43fb9c1d3807\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"9fce701efeabfdb6\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"23f059a4139edb97\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"129ee13c655b5d3e\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"0bcc5c714c307042\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"d4b75a1435f0f9ca\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"ea3cdb856f8b428e\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"5d768f7c6531d049\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"78859ccf88bef104\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"03880931dd77e50d\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"472e1d76d5438f26\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"a03acebb75f45db8\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"60e124eaa9e5a70c\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"38736ac6f660ff7a\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"fba0904dd5495365\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"4b63bc7e95c64f69\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"1a3ddc735b0a097c\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"ef293b38bdfb33d0\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"636e539b89b7429b\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"89f370bb2bd12f5f\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"70d5697cabe1374b\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"599089a5e1c8a408\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"52e9f8a3e231f6f1\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"409bb0d4e16bffba\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"7cfc3dc38f72aa4b\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"260838567273be37\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"1b1e7670d3235f2c\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"6ee0586d67351517\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"4443e13f820ded63\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"eb288128e872bc00\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"f26d424cb9653ed7\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"bca2f3364c0a52a2\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"0403162c4df1a094\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"9695ef9afab9ec16\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"865731055298fd31\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"e94c9b3b2861edcf\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"d43ebe43b6779f5f\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"65e814bed625259d\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"c7dd43321652d7ad\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"f4dae74c5dc29d63\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"26e05455fb9c1f70\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"94957cff31ab3fe7\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"0fb1e3e1607e4265\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"6d9493e105cefbb4\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"179d4c0ea0f7bd42\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"f9f6674b8ab277da\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"8cbcee1f3dece638\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"6b691bf8782827bd\",\"/knowledge-medium/src/sync/transform.js\":\"77dac833faec111c\",\"/knowledge-medium/src/themeBootDefaults.js\":\"3db0bf8d27e1955c\",\"/knowledge-medium/src/types.js\":\"22101f83b1e050c0\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"3ea0ce16c7ed35d4\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"f2e3ec9a44fba67d\",\"/knowledge-medium/src/utils/array.js\":\"7765064bf2390261\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"4696e43fe0f62eb1\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"438764fe0ad1f9b3\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"3747d4fbb779bc1a\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"eeeaaab0e33519f6\",\"/knowledge-medium/src/utils/callbackSet.js\":\"4b431ae692de297c\",\"/knowledge-medium/src/utils/clientId.js\":\"157c119759df951b\",\"/knowledge-medium/src/utils/codemirror.js\":\"1f9824163cd95685\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"dd4879ed9fdf8261\",\"/knowledge-medium/src/utils/copy.js\":\"49f1645508130096\",\"/knowledge-medium/src/utils/crc32.js\":\"bf8efaaaf772e472\",\"/knowledge-medium/src/utils/dailyPage.js\":\"fd9ec4a71508d860\",\"/knowledge-medium/src/utils/dbForensics.js\":\"166da3d38323922b\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"4fdf20ecd701443d\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"4e7e678f21cffe9e\",\"/knowledge-medium/src/utils/dialogs.js\":\"2539750092761356\",\"/knowledge-medium/src/utils/dom.js\":\"127f993c946691f1\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"0f21fb7fcb2c3ff5\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"933711fac4d2918c\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"a046d087f6711f12\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"49e9081812647620\",\"/knowledge-medium/src/utils/flipSlide.js\":\"b944ab7ef497eb9c\",\"/knowledge-medium/src/utils/fnv1a.js\":\"eb545798c8746c70\",\"/knowledge-medium/src/utils/formatBytes.js\":\"8f8787348b4f78ca\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"88e0d415aecbaf54\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"4f5e46ab038b9dae\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"ffb27abec571cb97\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"2165ea4cb100773a\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"9ac64acb98d21654\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"dc961d67e5e054e6\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"b58948af9cc33838\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"b07efd2284263f02\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"afe9859f2faf9bbf\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"46bbb273dee0676d\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"6048ffcd0b313d72\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"9d8d8497cd3e7a4a\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"aba1f0ac2f5bbedd\",\"/knowledge-medium/src/utils/markdownParser.js\":\"d7c8dca54c33c6cb\",\"/knowledge-medium/src/utils/memoize.js\":\"ab2f0e0a29903624\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"fd9235d500a72a31\",\"/knowledge-medium/src/utils/nameList.js\":\"4bedacde117f9f3e\",\"/knowledge-medium/src/utils/navigation.js\":\"72475ebb9643f4c8\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"557030c05162c75e\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"7af5f44921ff26a7\",\"/knowledge-medium/src/utils/panelClearance.js\":\"cb360cca4ed021ff\",\"/knowledge-medium/src/utils/panelHistory.js\":\"bee1ed56b40c1448\",\"/knowledge-medium/src/utils/panelLanes.js\":\"9fbde8c0b3e7c879\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"1ee4bd0168651c55\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"3af5c31976084020\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"e5534617431462b5\",\"/knowledge-medium/src/utils/platform.js\":\"4c48b27536da4687\",\"/knowledge-medium/src/utils/pluralize.js\":\"9c20533e7d91c0bd\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"96b2089e84d265ab\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"2f9d3b08ce2b3783\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"09aa3f5157966760\",\"/knowledge-medium/src/utils/react.js\":\"2bb3b3c36dd373a5\",\"/knowledge-medium/src/utils/relativeDate.js\":\"c5613fd01714cd61\",\"/knowledge-medium/src/utils/relativeTime.js\":\"bcde45eadf3e6957\",\"/knowledge-medium/src/utils/renderScope.js\":\"27313a4226e16eb2\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"b642705247e5d0ed\",\"/knowledge-medium/src/utils/routing.js\":\"9733b24f70f52dae\",\"/knowledge-medium/src/utils/safeMode.js\":\"63f3855c32f95283\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"e4ab95634dbd516b\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"69fcb6f9ee8dcbc9\",\"/knowledge-medium/src/utils/selection.js\":\"2e7a2df91e3c8c7e\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"80c15adb48a4edc2\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"3b6ea1df5aa3a4c5\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"12fca8470f101f21\",\"/knowledge-medium/src/utils/state.js\":\"aef66e1c75154159\",\"/knowledge-medium/src/utils/string.js\":\"1197a0513dad541f\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"4a71b20cf7d596f0\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"8262fffc71a9dab1\",\"/knowledge-medium/src/utils/toast.js\":\"92b1351990fca2ce\",\"/knowledge-medium/src/utils/toggleStore.js\":\"d7a43cb4306ca61d\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"f89e9e77961c4322\",\"/knowledge-medium/src/utils/userActivity.js\":\"aead89774d40372a\",\"/knowledge-medium/src/utils/viewTransition.js\":\"5d3922385e2e203c\",\"/knowledge-medium/src/utils/viewport.js\":\"6614dadf00839314\",\"/knowledge-medium/src/utils/webLock.js\":\"3d277ba0c2c97aee\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"5b8d76c3ddb9db7b\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"f26f5498ccd16262\",\"/knowledge-medium/src/utils/zipArchive.js\":\"9e2aa31f6ceb8fda\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"eb877f68a5fef052\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"87aabc73320c3e9a\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"beed08c0a25af644\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"1bbf424be2c4bbdc\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"c0a6a417a29e6e4e\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"35ae63e02fe16d92\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"a13606fbe6c9ea6d\",\"/knowledge-medium/src/vendor/react-dom.js\":\"9b41b671dd9fd94d\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"152449f00d4361b7\",\"/knowledge-medium/src/vendor/react.js\":\"bbc11ca257ebbfd4\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

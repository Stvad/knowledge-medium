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
		buildId: "bddc32999933-43b2dba3",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"51b78c3433e4f1a5\",\"/knowledge-medium/index.html\":\"51b78c3433e4f1a5\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-lLKAH1cT.js\":\"6da37c79c5a0305a\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"04785792fc8ff7e0\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-ihc_LD2d.js\":\"dc8792e5c318f5f0\",\"/knowledge-medium/chunks/FacadeVFS-BMYPgn9l.js\":\"b1d945d48f3bfda4\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-B8X1ZOYZ.js\":\"5f465ce218429bb1\",\"/knowledge-medium/chunks/MemoryVFS-DJc6Mqda.js\":\"4c2a91c347f835da\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-yb9JAZq5.js\":\"09ac64b14af58b90\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BoYK7-8X.js\":\"1910ff7f941c77d1\",\"/knowledge-medium/chunks/Preview-LNr-x6gf.js\":\"f3ca4f7242c3530f\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-C56VgJQb.js\":\"a70e5e545b6639cf\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-ClNnaExR.js\":\"b3a3e1950c953bf2\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-D2O0vnwi.js\":\"2ed745c843947ca5\",\"/knowledge-medium/chunks/freezeExtensionImports-BoJv7qx4.js\":\"b6f820d10acfb7cb\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-CeSypV32.js\":\"edec36e64b6cb9a9\",\"/knowledge-medium/chunks/react-CfDxuACh.js\":\"d90996ea931d5462\",\"/knowledge-medium/chunks/react-CheE2HR0.js\":\"50c4ea236e9dcf06\",\"/knowledge-medium/chunks/react-Cv-MMCbA.js\":\"b91a3f1a85d15a1f\",\"/knowledge-medium/chunks/react-DAhDfjwS.js\":\"5911347f7399d705\",\"/knowledge-medium/chunks/react-DU4ytw0a.js\":\"cca788e3a9590ff0\",\"/knowledge-medium/chunks/react-QuXAVYDX.js\":\"d1aa2c6723086ae3\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-B2ZBsjnv.js\":\"c0c954fe68fce9d2\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Bh_ZjGkv.js\":\"0e62c5f295af4eb6\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CKQE9_H1.js\":\"197570b8e52da3c9\",\"/knowledge-medium/chunks/react-yuCA-AxA.js\":\"d182cf6f89ff6801\",\"/knowledge-medium/chunks/server.browser-kEX1J3M5.js\":\"a8119d4eff7b2b3e\",\"/knowledge-medium/chunks/textarea-ScILoHZm.js\":\"21b280502d46d310\",\"/knowledge-medium/chunks/ui-CP0SdXCH.js\":\"d2b9d2fb9803b608\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"ca873658d2b8777c\",\"/knowledge-medium/src/appUpdate.js\":\"f4c8d06431d7a397\",\"/knowledge-medium/src/appVersion.js\":\"6571788e9c550fb2\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"658c10a6b923a502\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"51a201f0f7b32bd5\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"3b469799a7f1ed3c\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"70819988a9309cb0\",\"/knowledge-medium/src/components/BlockComponent.js\":\"92ad0ff92d4b623c\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"27d008602dbd886f\",\"/knowledge-medium/src/components/BlockEditor.js\":\"8493de31ce8d7a8f\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"3567efd2a4488384\",\"/knowledge-medium/src/components/BlockProperties.js\":\"b8044a7282ef1ff5\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"7c3d8be314a36a0b\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"26b221781bbb67ac\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"1c449c3b7150d302\",\"/knowledge-medium/src/components/DividerHandle.js\":\"0c0f033df2fef88c\",\"/knowledge-medium/src/components/DraftEditor.js\":\"a9151752c0a100c5\",\"/knowledge-medium/src/components/GutterPill.js\":\"0be06ca5fd115d8b\",\"/knowledge-medium/src/components/Header.js\":\"2969610ee893220b\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"24e7dfe40276d02a\",\"/knowledge-medium/src/components/Login.js\":\"3c50648f102598ff\",\"/knowledge-medium/src/components/SourceReview.js\":\"c4d3205d6b8a9a8e\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"afc74dae62cc9132\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"2eb471a1c78013d9\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"417b5b3e3d0b8155\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"830b42403bf3851e\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"8e40859f775214d7\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"26dd238659440eed\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"c5b68d58f3902115\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"330d6cb8e68ba98e\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"ce4a1ccb18ac58cb\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"cea5c64125b886d6\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"456242fd5f5e7a18\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"82fae59440733cb7\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"b14b36ce7b540f22\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"36bf214c7abbc661\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"e146739234181c0d\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"7b9c15577e79e7fd\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"06fe599278e708bf\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"cb67c1fa02bb03ad\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"db2af2b90d795666\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"5b163db425efd6c7\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"ebfd25222d06c79f\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"6d13a99337e2f49f\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"fbbd58eb982b3fb7\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"5d72d1ea37a4111a\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"6ca9bfe673609c1e\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"2a3a769be8c811d5\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"4ba549e0782b408b\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"c84fc497f8878474\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"4b620460a12a0a86\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"3367018ae638372a\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"0577e53b478af81c\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"dbfad08356619694\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"15ca6dd1b3c5f289\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"0f399ef32a1d1c08\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"a11b45063be847ae\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"14910f2669cd7d59\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"3803652cfa2a1bbd\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"a8970649d4faed4b\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"05f61dafebf28425\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"f3183aca0db75f05\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"9f866650437f83b4\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"82cf98f24b066468\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"58cb398f558e3afe\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"3580e65c7cad9a32\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"60af89194d095f86\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"b834ef8716f745e6\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"8d608d4171afb5b5\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"087534b66eb94a4c\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"609422c2738064df\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"b310504174779ddc\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"f463faa2bb97d88c\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"00c7a84d53e999a5\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"5b306a08367ce385\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"bb61f8e8c2ae9d3d\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"22b9f735ffdc6ff8\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"99eb68437761257c\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"71c7861dcc5eb829\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"5168844518a57936\",\"/knowledge-medium/src/components/ui/button.js\":\"9463865f656da378\",\"/knowledge-medium/src/components/ui/card.js\":\"ebe3e30d7c17b7c3\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"28f9ef8cc6c7c7c0\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"9cc50445f5d067eb\",\"/knowledge-medium/src/components/ui/command.js\":\"a87902e36f07e0f3\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"ae87cf98ed52d6dd\",\"/knowledge-medium/src/components/ui/dialog.js\":\"90db1e0d45be2666\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"009b9f9b9f4d12c8\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"926742b96a057069\",\"/knowledge-medium/src/components/ui/index.js\":\"aa0d3d49c2ae00de\",\"/knowledge-medium/src/components/ui/input.js\":\"0416eb2950885769\",\"/knowledge-medium/src/components/ui/kbd.js\":\"7e999cf26f62625b\",\"/knowledge-medium/src/components/ui/label.js\":\"5e015879a2d6d3b9\",\"/knowledge-medium/src/components/ui/textarea.js\":\"5ab83cd9e3a03d02\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"74890460600367bf\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"82a9b373ac70678d\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"a74cea834b4e3606\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"2997520b1a2c15dc\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"d2be0e01a092f528\",\"/knowledge-medium/src/components/util/error.js\":\"5511d7ec8abecf49\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"46434ea7cd2694f1\",\"/knowledge-medium/src/components/util/suspense.js\":\"a6355c74ddedee0a\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"57889305a1465edf\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"d90d309e574b6950\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"57ac501eaa3c4b23\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"3eaca48aac6ca389\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"485df376fa136279\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"059d2550e84d10d8\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"34cebcc8b104e44f\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"9ec1f07bf4dc00ca\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"1341986c612bf837\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"a1e13074f77447b2\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"c0e449211d05cfab\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"b3dba99bb1daf816\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"7b7229b3d551a4d8\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"e91ab0576690e112\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"6d0a79b27d19763a\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"38ecb4cd94d3496c\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"236ee0b6f817e4c0\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"a23b5f89b688bf36\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"81b3db426e68155c\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"3bc9547a449f996b\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"3804675861043887\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"75f4bdd07a7c7712\",\"/knowledge-medium/src/context/block.js\":\"ec9ac765873857a3\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"3568a1d69bb25535\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"d57c32f06e3125ee\",\"/knowledge-medium/src/context/repo.js\":\"f94b85e0784a8091\",\"/knowledge-medium/src/data/aliasClaim.js\":\"76290ea66009715f\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"bb12ecb763cef9ae\",\"/knowledge-medium/src/data/api/blockData.js\":\"42199ae6396d3a87\",\"/knowledge-medium/src/data/api/blockType.js\":\"d749d1deb76defc3\",\"/knowledge-medium/src/data/api/changeScope.js\":\"8aea86e27cf05099\",\"/knowledge-medium/src/data/api/codecs.js\":\"7e635e2a3a681621\",\"/knowledge-medium/src/data/api/derivedData.js\":\"fc2b4c9fe283a5eb\",\"/knowledge-medium/src/data/api/errors.js\":\"0dd19632fa2b7f66\",\"/knowledge-medium/src/data/api/events.js\":\"705c686748f8c049\",\"/knowledge-medium/src/data/api/handle.js\":\"0719104ef02454a5\",\"/knowledge-medium/src/data/api/index.js\":\"1e23a88a72b28467\",\"/knowledge-medium/src/data/api/mutator.js\":\"3949523a4ac9f428\",\"/knowledge-medium/src/data/api/processor.js\":\"241a7a47c8a426e9\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"fa6e94d557d8d71c\",\"/knowledge-medium/src/data/api/query.js\":\"81a8d04b227787c3\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"d40494722f09c66b\",\"/knowledge-medium/src/data/api/schema.js\":\"0719104ef02454a5\",\"/knowledge-medium/src/data/api/tx.js\":\"0719104ef02454a5\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"ddd98a64908dba44\",\"/knowledge-medium/src/data/api/user.js\":\"0f44283474627aca\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"92c0a45830af39fd\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"2ca2dd4b17d71789\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"b7096bcd6ddb5423\",\"/knowledge-medium/src/data/block.js\":\"584ab6d942c739d3\",\"/knowledge-medium/src/data/blockCache.js\":\"2d3e0d60a0cb5c70\",\"/knowledge-medium/src/data/blockId.js\":\"ccbe4d2f14ce3a6a\",\"/knowledge-medium/src/data/blockLiveness.js\":\"1ced6126e0b37e29\",\"/knowledge-medium/src/data/blockMerge.js\":\"0997871dc35a2f61\",\"/knowledge-medium/src/data/blockSchema.js\":\"c6bdecf18eac55d2\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"b0372e22c74bcf97\",\"/knowledge-medium/src/data/blockTypes.js\":\"16810dda1f407bd8\",\"/knowledge-medium/src/data/childrenView.js\":\"2a00bbb24abfe20c\",\"/knowledge-medium/src/data/clientContext.js\":\"99074c5a7bb5254e\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"0474ab4c2553ed78\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"13492a189d42c079\",\"/knowledge-medium/src/data/derivedIds.js\":\"8e59f87e4d8c248c\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"977811c872a3631f\",\"/knowledge-medium/src/data/facetBridge.js\":\"44b1982cf759ef7f\",\"/knowledge-medium/src/data/facets.js\":\"7a2d8394c7459d9e\",\"/knowledge-medium/src/data/globalState.js\":\"e3936323ea9675ee\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"c068f9f4846f479a\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"868970d9fa236061\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"b7423e0386e66170\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"ccc56b40059b90e7\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"a7882bbee23abb80\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"29d39649c08bbb51\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"71342f7a7f7fbb44\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"9ddd531f4abdb49c\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"813748c4409d4505\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"33b7ce3f85ecddb5\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"cc42900120f44761\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"208382a526b14f17\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"6ca2da3c1b3d3cf0\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"2afb8b93047c6c53\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"7047d0cb96a3a3b2\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"9ec198fb990e1921\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"fefe17f946384279\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"8a015d5a62980ffd\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"d017f67635c46955\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"1f2e3ba8f4489bdf\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"ce202a5b2d2f2d55\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"1cc00495ad44fe99\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"ee8be38e4f3707ff\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"a80e56e01657c36b\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"3b0ec2096e3d1c11\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"97de05906bc40801\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"98d1820f6dd2da0b\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"7a7b3c0df39ae8d4\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"9847cf28724d4c50\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"120076b68dcf9a91\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"563d7d49d521eef5\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"58ee250d6f692fa6\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"83b80081d5726149\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"169a2d5a328e8ffa\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"fccc2b884f119ea9\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"d27eec692a33fdb6\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"423aa1f09ea12495\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"8abbea41645d44f4\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"128ea35128357d03\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"c2075ec25e14108f\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"a44455b2bd35bf26\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"7d4ed29b1cab2ecd\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"0d33663ee41a1e00\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"7736422b541721c3\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"91614ec0e7ea4762\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"6f58a2ce6b884585\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"6c5be29be13265fc\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"a09a8f10bd123905\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"e361e851e48567e1\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"72af6183a07a0625\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"2729f9d50abd23fa\",\"/knowledge-medium/src/data/invalidation.js\":\"677d7f48f5a76ccb\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"fec46a50fe9998dd\",\"/knowledge-medium/src/data/kernelPage.js\":\"35ea0a044dfb7feb\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"f1617cad9ac21dd4\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"e0033293f8e22f5b\",\"/knowledge-medium/src/data/localDbStorage.js\":\"e5c067402104986d\",\"/knowledge-medium/src/data/localDbVfs.js\":\"40d9264adad2d433\",\"/knowledge-medium/src/data/localSchema.js\":\"5e7a072b011a7616\",\"/knowledge-medium/src/data/maintenance.js\":\"309a2473709e8295\",\"/knowledge-medium/src/data/mergeProperties.js\":\"93381413c784175a\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"0ab3486726224db0\",\"/knowledge-medium/src/data/migrationsPage.js\":\"4d62b1e513fa6880\",\"/knowledge-medium/src/data/mutators.js\":\"1ed0eba73824d92b\",\"/knowledge-medium/src/data/orderKey.js\":\"394d03f94f434d87\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"fe856fd682a4d4c4\",\"/knowledge-medium/src/data/outlineSurface.js\":\"750b77264bc1a5a1\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"87a336e36cd23a09\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"3a8f3903a18d9e39\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"7f40b4597662c8ad\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"942e6ca6b07daed5\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"3f92acba528ff49c\",\"/knowledge-medium/src/data/properties.js\":\"c0238d96239b6ce9\",\"/knowledge-medium/src/data/propertiesPage.js\":\"5fc4bebbe9b5b331\",\"/knowledge-medium/src/data/propertyChildren.js\":\"0802e2a6ca4a0786\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"3626405fc74e5061\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"7a5bc6a90b408d1b\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"cc7673170733c558\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"7f5ddcd6051efe25\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"6b89d360ceacf9c2\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"6ff79ce93af0ec8e\",\"/knowledge-medium/src/data/propertySeeds.js\":\"d753aa4e4aeb9d38\",\"/knowledge-medium/src/data/recentsPage.js\":\"2635fd7b63a05fb8\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c0b15ddf82533534\",\"/knowledge-medium/src/data/referenceBlock.js\":\"edc7f5090d6e7088\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"8ce9a090182fb927\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"a24bd659be98697a\",\"/knowledge-medium/src/data/repo.js\":\"0d76a69c33a0218a\",\"/knowledge-medium/src/data/repoProvider.js\":\"8d8995d902e4021d\",\"/knowledge-medium/src/data/rowProperty.js\":\"dc5e389416d53a70\",\"/knowledge-medium/src/data/searchFilter.js\":\"b75246eca882b497\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"394619a195ffa6c9\",\"/knowledge-medium/src/data/stateBlocks.js\":\"7d9c03c83c7147bf\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"f38f58b83c2b8008\",\"/knowledge-medium/src/data/structuralInsert.js\":\"042ece15743e177d\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"118212aba0fb5830\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"b1539efa9cd97332\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"53eeb4041049440c\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"bfd8a88de9586ab9\",\"/knowledge-medium/src/data/targets.js\":\"e2e98e974c7844b2\",\"/knowledge-medium/src/data/typeColors.js\":\"678440949b365669\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"ee6da49d59b35b91\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"6ee3ca2f90de1438\",\"/knowledge-medium/src/data/typeExtraction.js\":\"1bedc03a6fad1238\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"01a7c909f4fff0c5\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"e73532edbe2d6b43\",\"/knowledge-medium/src/data/typeSeeds.js\":\"6116ed27160d52da\",\"/knowledge-medium/src/data/typeTagger.js\":\"a7b0ebdb4088c1bc\",\"/knowledge-medium/src/data/typedRecords.js\":\"bf417e1b41ecd7af\",\"/knowledge-medium/src/data/typesPage.js\":\"9b840b8fe8984037\",\"/knowledge-medium/src/data/userPrefs.js\":\"7751dff147fb3411\",\"/knowledge-medium/src/data/userSchemasService.js\":\"0f368ce2c312443f\",\"/knowledge-medium/src/data/userTypesService.js\":\"dd919a47d2940a17\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"444754018a145703\",\"/knowledge-medium/src/data/visibleChildren.js\":\"0ee3083aa5238637\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"fb0e4448445f820a\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"51ad7c8752516b56\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"f55042d709b6e1c3\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"0bd755b57675f09f\",\"/knowledge-medium/src/data/workspaces.js\":\"1470345969722064\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"16a822f7aed092c9\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"9637ac8209484e21\",\"/knowledge-medium/src/editor/atTrigger.js\":\"7d2a35499fe37f56\",\"/knowledge-medium/src/editor/autocomplete.js\":\"b77007a7e92ba4b4\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"b9210c0268b117fc\",\"/knowledge-medium/src/editor/contentFlush.js\":\"23c18a13910c7c5f\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"fc741913a3a8e136\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"7674848a538d6140\",\"/knowledge-medium/src/editor/insertImage.js\":\"7b1d538bc69c9af3\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"3788d88689777f43\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"3d2367baf9c130dc\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"2fa5da2217955775\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"570d32b1bbd53afa\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"213b86a61d76f60b\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"4523c2022a3e4ff2\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"8f07d481dc59a377\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"b340534ac80e66ae\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"737efe74e656e99c\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"3362ced32cb38fd1\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"5835536173aba388\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"4a743c8e6c8def74\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"0941d2a9fdec97d2\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"70f65743734ea15a\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"c9b308c7069ba7cd\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"125f0b249cca4988\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"3ac4d70eea48541e\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"cc370e7e6438a06b\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"bc9fdfa10c75871b\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"8c6e9fa1f3f252ed\",\"/knowledge-medium/src/extensions/core.js\":\"c2ae7b1fff213ace\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"9aa37d5e73817c9d\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"9f4c163a489033dd\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"8872ae1579842354\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"bd5a16b5cab7193a\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"7b1a5203d86defd4\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"ea0f773da8fc8357\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"746626936e2c958d\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"5c119f859599e2f3\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"5b8b99d6438fdd55\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"5726305a48e986bb\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"3ec0165fec732326\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"ebe2b7c55de6c235\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"b242edbdd014eef8\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"07ccb7edd49131a5\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"7e16cbe81739715e\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"20c0b6755583a7e7\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"334d3d59daf365be\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"a675d41f2641c773\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"418f5cc73d5da48f\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"b0fabab3dbea64d4\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"a56d88e562507af6\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"bda72c292bdedc68\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"966111bd219165ec\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"ec83b26310cdc186\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"a435959b1157f07f\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"f9cc1f497bc33104\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"0eb59d32287f379c\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"fa2d006731399a1e\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"11b0c4871dab19ea\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"acf1998e0b18ef36\",\"/knowledge-medium/src/facets/facet.js\":\"b0de84c99eeb3837\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"3b34fc10ad6b301a\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"2aa103b0cfdb6ec6\",\"/knowledge-medium/src/facets/togglable.js\":\"02b8f042a4b67108\",\"/knowledge-medium/src/facets/variantFacet.js\":\"4d3bc79dcadb5e24\",\"/knowledge-medium/src/facets/verbFacet.js\":\"0a48a43173cf3918\",\"/knowledge-medium/src/hooks/block.js\":\"4f8b63f7fcd2e63b\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"6ba09c5817cafadf\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"6726e8202182f9ce\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"d8266ae839b7db74\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"e7e732c514864c72\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"ab7a084c558e821f\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"7f5c5aeca7b35f44\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"58652a1ff99c3f1e\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"6bc35f15cd1811ab\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"dadbdc126cf93d8d\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"5a033ae18a856633\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"b626f05ee4d563c7\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"a2480b84c98b7579\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"d74db5ca6e8f639e\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"2ff9e7557c700376\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"b2b0f38c3dca2668\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"cbc1b4aaa8aa97e9\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"0c427a716f3efc4d\",\"/knowledge-medium/src/lib/utils.js\":\"5d15cf60c41a9e36\",\"/knowledge-medium/src/main.js\":\"0fae24d88c207934\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"38b69d0b51f0cca3\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"b4d858481fdb8c4d\",\"/knowledge-medium/src/markdown/context.js\":\"cad496f3f4c8d71a\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"6d04ccfbbf35f7d2\",\"/knowledge-medium/src/markdown/extensions.js\":\"239f7b904e2cc67a\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"9b8889e87d5bb8c9\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"dbadde7f10c6c1de\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"52c88f3b80d1a0fe\",\"/knowledge-medium/src/minimal-editor.js\":\"460f164134e886c7\",\"/knowledge-medium/src/paste/armedCut.js\":\"c0405af282db4851\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"58562e3665b6c72c\",\"/knowledge-medium/src/paste/clipboard.js\":\"f4518f3e6324149c\",\"/knowledge-medium/src/paste/decision.js\":\"8f4cd98afb1970c2\",\"/knowledge-medium/src/paste/operations.js\":\"a797f1180654b3c2\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"a46a8cfb1187fd5f\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"60d0903c48b672f6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"fb422744ee2a262e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"81113eef4947ebb9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"e24520741c81148f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"d4025d640e066897\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"b7e9c349ad6afb6e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"c69c694622324577\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"12f44b5a1650c52f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"d13b955029e48836\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"7314f758695959ea\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"e4638afc9b27be94\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"189cb6f0c148da4e\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"5060e072ca3c73d8\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"c7ca142017f975f7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"afd12a613a6922f6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"7ad85f8d1d297b88\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"e40debe4f961a30b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"4d714420f814e2bd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"1e559c0a191193b9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"accc994e00abcee0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"30a3550a102f2241\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"a056586409298d9a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"40af01166989c3fe\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"6d479f55ae7d9e8e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"3d0aff9123084992\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"0acc8ae897f59694\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"5e33ea7a99262b1b\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"ea77fd25e4cf3edb\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"f350bad870473f1e\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"8fa7ccd0102e6bf9\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"d270e0aa1b3fe371\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"f8b446e826cad910\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"ac51267c1b0d2ae3\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"07601e49ee100452\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"8024d78e268516e3\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"af393a24ab2b84f2\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"4edc7814284990fc\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"064100167ef31f4e\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"6534d2c30e5ab1a0\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"8a353819cc0039ea\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"2895a2901e13df34\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"502533697d920755\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"83fd3adce781f1fa\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"5031c4ee532b7f66\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"5c8f0df82cd3e19a\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"34e26b49672a376b\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"de127a6b4c1885b2\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"711789df61409365\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"55a968513d8c0de9\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"852faf92621cc761\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"c38dffea14751406\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"b394d66040aac57b\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"ff5123a542d97553\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"a36a1110840b2054\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"4425947f8f6cf475\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"de9f261b3ea7eb7c\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"e11e5f5c1110c62a\",\"/knowledge-medium/src/plugins/alias/index.js\":\"77099dca1af6e879\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"fcf7f544371eb2ab\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"8a80967076a08239\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"bab52a93e80d2463\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"ed9a20b83702400d\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"713a2cb0e544daac\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"ba66b1bda4d6409c\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"acfe41e12340d98b\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"fe3a06bf9d224a62\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"828d583c3876aee3\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"a12b08db50a7525d\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"6e466f0db4197686\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"4859c0537e02b900\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"3926e83ce82c1e99\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"295d09ec6dc9a7e6\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"ef0b8d39d6deefc2\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"4d1acb27c4270afe\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"b2a2b312f82b82ea\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"2b7496cb49062635\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"e09ed9411050b650\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"e6bf5482c5b7239d\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"cf7c2ffc8da4a18f\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"d71dd9c8768c96ea\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"a05434cadee72132\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"6c5af5d71b09dcc3\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"fc4d587e197bef66\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"cc0bb0c04428cace\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"2c6d91b04bfb3ad1\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"13dc0c0bee40e04c\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"55394cb450c560ee\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"3ec322b2fbe5e43e\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"8d59724617edcb6d\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"33912afed0a72c92\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"5c2dbbd67071da3b\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"a5da5239ca85d724\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"9896d5c5a6e5e2d4\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"23490b804fdb0030\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"5bc669b7f199ae39\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"0895c6cc4f9c890c\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"5cd58bfebb4495d9\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"211f79027c5e8125\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"ae945ea5addcf69f\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"8c17bad11c4c5a8b\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"6e79090786841be4\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"9430707d8498e21f\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"cc6305349b10f24f\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"0b2231691044ad6a\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"15682726f664e735\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"c60541e0b9a910e8\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"0ed1bdf184304077\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"de0b038cc3a5f3c3\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"f78954422e0d9f90\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"7bdf78fe3cadcb7b\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"9a1d348d59c36259\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"82b22a51381c2f48\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"2e8f8dee59533599\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"71d32f84cae7e2c1\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"b8b9897f79f256ef\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"4e29b877c6cce20c\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"25c5afa87d3ac21a\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"ff52d75a1009c2c0\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"d3621f4288e7771b\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"02acfc9cdfbfb109\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"f17202ee6c9f77ad\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"98878df98195ff41\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"2098f66829074627\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"c393c4cd34cbf427\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"1d9b2b2a4fb83bd5\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"a6623406cf13a504\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"d60f62197ddb52b3\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"2b96ce26e59a2c16\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"00d68e8c3751ef73\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"e8bfb848fc8372c6\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"8dbff001b1d7657b\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"3c3ffe7db1d428e2\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"662cc3deb6a8f2c3\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"7dccb27d4527a592\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"e67358f6369d14ef\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"04694868de346e4b\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"98d684398a3aeb4b\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"f708f9ad53eb82ff\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"bc8245bec9b62f94\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"ad15cc49241832cd\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"5690b18f06db0d40\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"6234f0eff6851160\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"3c50b9d12a1dc667\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"c302b0dc01ed3092\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"92abb6371ef8b6dd\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"2112563415c978bc\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"bc53732427f0acd8\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"c3e08f2814fc017d\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"f6b9afcf74776a49\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"1a19ee88b349a438\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"13c48208626c131d\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"6290d64d0e0200e7\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"0739cdf74597e775\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"1036ec44b4ad57d6\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"23342db06874efa6\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"81597e189bf57af0\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"8ea2ca6a6770bc2b\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"83d7289f46433516\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"5a658ce0aa7c8872\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"9a712fb25a250e31\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"6cb6088fa537db16\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"668292c4e1a07203\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"e4be79bbcdb5a20b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"e03ac730740cfb3a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"f686d664ad9498b6\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"e26c3b720b2308d7\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"13dc28a136507325\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"e5167f5a91dc5e48\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"5b555ec12e988527\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"cee5df94fac56e30\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"27beba491e7b30e7\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"3f6d8237c45f033e\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"f4ab159e9e2a1610\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"14910cf602467225\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"f4f6304fa018a347\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"072b6ede0c7c34b7\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"cf6c604b0fdbe69e\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"d6a8c2d78e1e7e68\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"a86f1adc97affd04\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"0dbc8eecba083ba6\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"37641302be8b153d\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"aacb94ca51c01cba\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"7f629c75dbead8f8\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"e841538704144779\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"db7405d0e19ed969\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"7ef6ceb1cc1e93ac\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"36eb9a7183029c31\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"637a8dc7abeca578\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"16585e95942c0495\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"4bdff59d4d7ad5ce\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"2ed9a67fb414fce7\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"77165fe75641e18f\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"8571d4e56405a821\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"03068cd24001b1f2\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"bbb848c39ee07c24\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"ac1aa27db72049eb\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"8c114b78a2fae059\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"d92e977ec666adfe\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"b76b37b7c59b83dc\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"acd535bf21a18e56\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"0f9a6bf2c6aec875\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"5451e7408afc3819\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"e34abad5e88a6400\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"70f88caf152deb52\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"443a1430965a0b59\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"5113a9fe91f4e914\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"ece981d80c81e1af\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"44848a7de166ab98\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"951c127cbfc915c1\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"4d38f67c85055454\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"6e9fa16f704aee5a\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"3a478e468e6bf4ab\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"8c404b7ecb2edc04\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"4b55b86079c135cb\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"992ef753be9d2a5a\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"e4d7a3b716a38fc0\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"c9fd26efa166449a\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"91d8702820382230\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"470f6e2c6f39b580\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"6ccfb5601c0798e1\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"0e5e94c1eae07e88\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"2254bd4ac98286fd\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"5ddc9d3d6d84aee1\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"6855e96316a13d4a\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"9545f04f87bde4b6\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"c7c6e5c6c4b79aef\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"6e6648d88a56a144\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"f6526aad2566509c\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"0e25ccd47bc166af\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"0bb558dd4fb9a69b\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"e0cc976d61f481be\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"915ef8d6ba5005dc\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"54c0874070e1b21e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"bb5eeac2dbfd7598\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"0de847f890cf66be\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"678c0614309de183\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0b86aa45d6b40dde\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"85ab073733625781\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"e9e0f3cb283b6aba\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"4bb0312d6720bbb6\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"af47ec5cc3787d78\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"c89d0cd2bd46ad48\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"5e22fd317df9a89b\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"6c9b89c7f4d19e95\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"4b238584c6179460\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"68e681f63d153f9a\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"08d4c37e4ffe8d26\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"a3e009f2f70cf045\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"8867ee998ad70596\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"ae69b677b957c40b\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"79d7fa94529906ea\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"ef8ccb8afbcda414\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"c414f5dbc5fcda58\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"6ec0278e6640c444\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"5bf7c6a2c7d59391\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"0f987aeacfe1c71f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"d0ab8ce65a255621\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"f1b64498d6a2a5fd\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"06ec7a23b5226140\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"4796a50558792b0c\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"bd86831bd67d058e\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"881da85fc4ed8796\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"eaccbf66645140f2\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"4c6c9d28b28df467\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"9c3fe97201b28245\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"cb2e3d38f0ece0e6\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"def2b5979e66cb2c\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"e0f70d7503ebcb4a\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"cbc3f5130083e3ac\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"f27cdc9bb2c4b929\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"f691016ea43ed082\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"36d0d0dd4d5095f6\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"231db91f84015afe\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"b78a31c63f384439\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"a506ff0abcb23738\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"58cb838f849a01f3\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"58370cdc1316dec6\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"7e28ece39969807c\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b341bf94d34a1848\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"96c9515f651f5bee\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"217d7f502f5bd428\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"919d59238a057ed7\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"c86462e2fa3f5465\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"ea1deb4c843ff662\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"1bd0bb1e17ba1270\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"3e22c2d0d58bb25f\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"338085811ea70871\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"68ea9a54dad41b30\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"7f0cde95a40d790b\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"c19d52459be58c81\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"388cab67210a6f27\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"946b4200dc73d8e5\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"5abe3dfae7b09c3f\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"a0f943761295accc\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"9006ddaae78d5a67\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"aef99435c01132b5\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"761c744f823489d6\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"24e6b1fa81e99016\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"95fcb9d2dc7fcf76\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"b1a50bbf6d68d314\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"037edab35bea4cd7\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"6f740ba72948b001\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"21c07e4627e9c0d6\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"ee7e22cd6095b207\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"4d2482f055cef0ba\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"85c3822f2b2919d1\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"b1a7c66db1467a13\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"8c4368fc8cd70690\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"6e7845875c4eccbd\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"02d3d179c2fb8c40\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"43c572ed25c1549a\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"028ecd2674e1262d\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"db7d780a1ba36c34\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"3c82df5e5cccb106\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"49854ea1f99f230e\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"d8eff39baf1ca333\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"3d8d6b714757b598\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"deb67c0ca2ae694e\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"a28c715bb167ff76\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"450d587cf3ec8cd3\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"e8d3a72afc637faa\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"d0a826edf245229c\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"5c3ae5d90c6a552e\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"07a70970fd69bef6\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"680fb291a67d9314\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"76b44d3629b9bbc3\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"1dbb61c1ff1d589d\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"e033745211b57db1\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"b49659b1926d5fce\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"4a7402b127f85d50\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"0bf68c504bcc36ec\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"8337665d7dbe8f5c\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"854ecdd2f4946f95\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"36994ac52a8f05f9\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"7335013a04ad14c0\",\"/knowledge-medium/src/plugins/geo/index.js\":\"d04926ab9cfdd90e\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"240d947df2482f0f\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"6abe7eca14517058\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"d29695bc017d0317\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"d486dc712a1f83de\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"e1dd277f02813e63\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"a53a413516ea71c9\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"e15effe51cbc41ae\",\"/knowledge-medium/src/plugins/geo/query.js\":\"ab5895e4613ab4fe\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"a39bc1700bd26518\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"dab34c1f60ac5a45\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"55dec44ea9aa2c36\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"d2f74e35d9d448a6\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"a856ae2206f85932\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"b392ffbc5dc12543\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"074b43d700a8230c\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"d65339dd218c612e\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"8ab47d97d861b320\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"59bf91eac5f8dbac\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"100b557500e81d45\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"27e845cf9674ff29\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3e6a5c079d98d805\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"812e81e8a6d00694\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"37a8578f58841aee\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"aba506665233f6d6\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"1776cf76557d3d14\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"9188ba0697f3d82e\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"d9c5fbd1bd2e6143\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"0b10224943aabcaa\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"e5a8142104ded5b4\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"3366e36ca69389d7\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"d5950e21011a0fa4\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"cd700e889b806a2e\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"8aaba672c263c8df\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"8659863c8c27c436\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"e41ddb6635188f49\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"26c85a5f00d4c88b\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"e427e5edda15d882\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"f868a635d775f4d6\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"cd560968e72376a4\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"1560d081b93bdd95\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"70244fbcc50c4c8a\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"7c52c7d323c2b448\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"39f0a7ce3147b1f0\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"7a9476bc5f1254d3\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"937dc9f0f14819e8\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"b7174dbb138061ad\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"1da71f2758634eeb\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"5d71414984382711\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"7024683d113cde73\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"5b9091c014e64d2a\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"50f42dc4743cd314\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"35f3b6c582b435ac\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"fc8ef2b943a439e2\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"b349fe001faa9f8b\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"83124cc62e89cff0\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"aa62ad4f9b47ea16\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"cf4680e0079a2d8f\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"b7956ccb3978e368\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"86681fe0408c8fce\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"9c2c9c48a0a96092\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"d73d5262b1bcbb32\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"fbdb1b7aa3a60388\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"cef2cc7caf2205cd\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"48d0ef4e733501ba\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"723dd3a7679d21ad\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"25875af2c0c2f558\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"4cca3a229d5506d4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"31a9d06e62ec60f5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"29e77dbd4ea8ac8c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"e5b51fb37b44aeae\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"b5ea2138914768d3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"f48a5abe625deeed\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"6f6259cb03ac3070\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"f2dbc1bd438c72b5\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"b9d31a9aced36f38\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"077f60c7b88d3f05\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"7b9902fd96d617dc\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"0f3aac0eb2ea9cd0\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"3ccbb00a2a64eb25\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"b5b84b1625455016\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"81535df5975db615\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"69823a4085eabcc0\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"1255d22cd7a9d8e4\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"48e6105cf696a7de\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"168b753e596d4c75\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"27b33e50153bac38\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"941963e5f62aa08a\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"48dca1fd79fed50a\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"52991c706ce078a6\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"8392726db74a3ceb\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"db134523d797a338\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"117d733e20c0410a\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"68230a3f55e862bb\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"b61a97deaaf367c0\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"cabb3f663d8d387b\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"fe054b3da202e0ab\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"2e7ee749c64d6a88\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"097df3346930deb6\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"676f3d6555f158ad\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"d7c078a206a4be2a\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"767235a0b291b658\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"25a38043b8190e80\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"2afd4825ed8488f2\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"3a9d6929f0d7b208\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"2b91e1e40b84ece8\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"d41c265f0e5f572b\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"96db30e7ba8ee177\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"51a030cc48a98832\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"9abf92c7e2d3ce0c\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"0b9907af0a4b5f33\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"6c897c4f2a31a24a\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"6a7232c708c35f5e\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"f107b106ba74a36a\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"58c71bbb6eb2f6dd\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"a845ae56e2271777\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"7aa2c899bd49750c\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"5bde7865594096d1\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"dd941a2174c007dd\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"9245fb4a0d2c45a7\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"93548f0f4d9cc76b\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"3ddbace1dc8e866c\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"6d5da88cd09059f5\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"ae3d93e20a9f95e5\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"105de0131d06aa1b\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"e9c4791444f573eb\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"bdcc81ebaf1027c1\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"a8471207aec3b755\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"0196cbd812c336b3\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"02f38649f0391e11\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"667d57f5772d51f4\",\"/knowledge-medium/src/plugins/recents/index.js\":\"f8b57833ab71a12c\",\"/knowledge-medium/src/plugins/recents/target.js\":\"3f7bffcd02f1abbf\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"6842511492e6ad93\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"89119be745bc0539\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"364a9245ac376940\",\"/knowledge-medium/src/plugins/references/index.js\":\"e71ea7fd01d7f9be\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"dda576c4dac68d91\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"811c8bacea7e5478\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"3632340b6fe84717\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"65dc50cdd2283da6\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"714a2c66ccdc1e23\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"ab8e4c91c0181a0e\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"1a279b798bdd6870\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"2d1ff5c3621a12d2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b326d70ab0c8a489\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"81f054105be65698\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"2361763b6d2d2107\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"b7c1adc5d9d26b07\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"95c1ce0e9bca77b1\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"8114c3cd3ee21309\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"d1b665e60dd1f14e\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"ddbc57d91f0a821f\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"d2a89e2497c2233a\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"bfbad3357f1b5379\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"5900cf74379ed538\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"e137c066d91041b3\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"eac39416484f0ed3\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"02f08020ee95648f\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"b04b7cb4245df6c3\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"48eb4db31ca453bd\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"cb2874abda95d2f2\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"36506fa682faefa2\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"493c9ede2674bd31\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"d4140da3545fa727\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"19bdff1eb4e414ba\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"bc0082a01c1f7ad1\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"4ab42e70629027b5\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"6c3fc1a4116ec2df\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"63d3e0254dce8de4\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"21d8ff2e8b5dc8bb\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"90419cb871df11a5\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"2cf76ec8d0e381d9\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"5507abea2d442997\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"4faddcdb3a758587\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"040bf7a3b2ee5b32\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"37d01a46dcc15d61\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"4f2f8d87398845a2\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"a898023262a5ff44\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"cdcd59a283b3ab88\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"c1c209404e2ceadc\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"5533f48e28de7707\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"9bd0801c12433855\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"27a3ce06d567553d\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"1ea364de4a619b2b\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"aa8cf679be90d903\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"95be3d7dae0fcd09\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"ffc3cfbe0a3802be\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0421b98b76daa052\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"8ce0b318a486cff4\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"af461107228add5f\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"94f343c70ec43b97\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"6189ef3d85f348ea\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"098066a0b39051fc\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"39b67dc651cde31f\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"c411413cb1d32936\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"18fe92fed41dc29f\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"c60f02c2a8a83e1e\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"2ccd1c664fb1a593\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"6db7fb822926400a\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"b0dc8751142fe307\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"993eba80edfa640e\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"dc7cfb2fcc39b4fb\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"d66c3e8c12c988b8\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"3626f998649a8c70\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"c8bd099410bf13f3\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"305667b713cb20a3\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"11d63d412dcc4bda\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"96d71983cc6d11c1\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"359892c8a0f419f7\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"c04491e88b77bbc8\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"f3763d81e56ccc37\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"d1b074a50494e008\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"d56a9303f1beb159\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"4fd8a1f8abbbf6f3\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"b16e4a68a306d222\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"ff91e412168a7187\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"d1a010309e922868\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"98409b72a8623823\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"1b3a3d9edc4557d6\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"0428e8ddc81c58d6\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"e8e7c8d04166d92e\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"3d8999a9331f1f68\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"8166feca78746b4b\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"beff0e2c0367dc4f\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"86afba578f074314\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"e7432761dc678d24\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"6f736025af76b819\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"dc07a24c2f1ded70\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"ac0c8614970201be\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"7cbcf331f8ae23d7\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"086e987d2be10864\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"ad5545cbf166c933\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"fe15daa3164caa95\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"5d3467c8bcf8e014\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"a9a560d841a2f0e0\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"a8ac739104e51887\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"c5e3989a18cc1947\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"6544beada5a0f5c8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"0bc210ba40f2e605\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"1d6f21f309e01d73\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"8af93bb2e89efbb8\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"644f24fbd97794df\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"7a8fea23a7498477\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"fec5cea5fc0bc875\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"a271502506173424\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"4d1552b7b0afb217\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"e7a43c5b834a05c9\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"23b134cad60149f5\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"95b70905f1efec95\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"9a93d0420be8f325\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"95e83d265dec5955\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"d74d29f6bfa69fa4\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"51af59ce83a4c076\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"f80afab238172262\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"754a8d011e304bd0\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"03a09b4394433ad3\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"79670bbdda2dbf81\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"5c0ff357d22d4720\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"d14219b1ff4960bb\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"9b40e32ec696a01e\",\"/knowledge-medium/src/plugins/tables/index.js\":\"042097da8d373e30\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"e7a4601c31af251c\",\"/knowledge-medium/src/plugins/tables/model.js\":\"d7c6a7ea15b7611f\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"9579ca6806c9b9ef\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"1dc4c6a8492f462d\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"b9d907af9da2be68\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"1008c3b97ddae68c\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"8248f2a1a671988c\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"c8fa44b55f253759\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"c794f58374348111\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"2b5c1d63007ec42c\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"63e0b84f0977d1ce\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"1709ef8c1f8122f8\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"a98f0bfda299743b\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"f4c7408709b58ba0\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"fa348239d280c614\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"efb3fca961437df9\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"f6b2d1422552ba62\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"833a15f0a08d3911\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"4303cef574ced37c\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"20cc686b0976d461\",\"/knowledge-medium/src/plugins/todo/index.js\":\"2aa0966c21187128\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"fec4d4bee96b3140\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"6128bc0fa576742e\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"8ac6ae1e9fa93cad\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"6bdc8199b8335ec4\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"a5e09e1cb34a029f\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"6df02d86e04da316\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"aa32e8901df5cdad\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"ca8fb423d20b328b\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"526a9cadd30295ad\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"faf63e211b446342\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"752b76da91415566\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"67f4be8835501590\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"9116ac6f32cfa484\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"3b5457583bc73be8\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"984d37bf53f046b2\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"d857c368f87b715c\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"db65fcb0a97b163b\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"e74d1480028ff24a\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"8b0d28232caa5fbd\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"636f90e99b41e626\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"ac73c51f43472915\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"9dff68214b4f94bd\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"be923c7a9d8aa3dd\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"104b5ae6db5e2a21\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"8e43d83b8761052f\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"c5a8bcfaa0ceb15f\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"4c6427de6d926b71\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"f3587b46b705cf0c\",\"/knowledge-medium/src/registerServiceWorker.js\":\"864b50338a65fde0\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"9cf2f09635239e95\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"f69a546dab60a25d\",\"/knowledge-medium/src/services/authStorage.js\":\"73e5cd5b6764d13f\",\"/knowledge-medium/src/services/powersync.js\":\"68b277c5c3a1d024\",\"/knowledge-medium/src/services/supabase.js\":\"33c74d98365636aa\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"fc243491e189915b\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"4a1797b6761b22b1\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"71892c3a28cf876e\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"8ca2df2b51504dcc\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"24419b288c32c578\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"78e6e16fda4c889a\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"9c872615b2d307d1\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"34307b3235b95c2e\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"6ef6722e4b09ce9c\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"8f026fbbfa41ccb5\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"30195b7e70971200\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"f90ed2cb4db01ac6\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"f7b8c1bf8af00c91\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"7ec0f2312c9bf337\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"09ef1e22910a6fd4\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"a4bb94d19d4293c1\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"6d2d15a7050b4640\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"660d03a79e60587a\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"a80b9dcd14bd5399\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"14752625485cfee1\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"01adcfd388ec44fb\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"2917b7fc3db140be\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"6f757c6ce383c3ec\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"a8a070d2d2bb00cf\",\"/knowledge-medium/src/shortcuts/types.js\":\"bc0901057cb4178f\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"86f39fa8f674795c\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"5e760f63069433f9\",\"/knowledge-medium/src/shortcuts/utils.js\":\"e10345d92d3e55b3\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"5888a04d10695b77\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"cff47fa7a095d1c2\",\"/knowledge-medium/src/sync/byteTransform.js\":\"a5468b962272adfe\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"f3b8c2fc64c4425a\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"52a06008de2a13a7\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"101c3b60567a88f4\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"9a4a49fcdf6f0de3\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"f21db5c3aec1f349\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"7f53b7c07ad334bd\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"ffac395fb351fd21\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"476af6913b5e1f11\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"e9e8cc7c46d4dd35\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"9328cbebe4cef5db\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"149f2eabf2239efd\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"b0fee1323793bcdc\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"270825197bb696d6\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"144156e2752bb0e5\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"e3506957fd80cb8f\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"8fe28e57e03d3e9f\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"d92fefde2dfbb2c4\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"9ede9b2fa58f50d9\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"010949adda40234d\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"de005eab910d2b82\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"82c25e2896982a7a\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"53f303d0e1d1024c\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"6ae5fe50c2be47f4\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"ed4caf25c581f581\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"5e502da16594c367\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"21d2a2a6891a7163\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"2dcdd7a6d4cd7dc5\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"8f629f6bdf745be2\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"66513743aed0890e\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"90e09872a2145bad\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"adfb37533f2b0b7b\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"f52f3e36d7445540\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"c40d6b84b36ef151\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"e2c2997fc93f8a95\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"085cab099a2fad61\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"163894b2fe8e9f9d\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"aec37435e3287c93\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"c4e62a3396756176\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"2b65d340da561182\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"8c4a977a8adb9db3\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"0accf8317f2d655f\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"758c3b32c60d93a5\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"e4303c6a6a3f7783\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"4a6ced8d0f96c5dc\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"d811363ff6384666\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"6d6a4e93d8ca2aa4\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"7b1a60a772fe9834\",\"/knowledge-medium/src/sync/transform.js\":\"dc6c904f2327f801\",\"/knowledge-medium/src/themeBootDefaults.js\":\"adcf90d8937b73bb\",\"/knowledge-medium/src/types.js\":\"2a0bbf604530d9b7\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"28b25e9a7d9c4ed7\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"3d763b60a53b11d7\",\"/knowledge-medium/src/utils/array.js\":\"57cf46b4f3d5cf37\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"6a3e53a14688631d\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"477861c379f8f925\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"703351c0da41988f\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"57fccbcd190b9eb7\",\"/knowledge-medium/src/utils/callbackSet.js\":\"29d1ccd4be39c403\",\"/knowledge-medium/src/utils/clientId.js\":\"573cb7a3f3ad0a83\",\"/knowledge-medium/src/utils/codemirror.js\":\"024c41ca4db1f654\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"80b8f2db1e64d77a\",\"/knowledge-medium/src/utils/copy.js\":\"d7c12f29ac44f8db\",\"/knowledge-medium/src/utils/crc32.js\":\"0d2ce0485cde7e83\",\"/knowledge-medium/src/utils/dailyPage.js\":\"19abfecc409082ca\",\"/knowledge-medium/src/utils/dbForensics.js\":\"255372d865b3a802\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"b3b1cc87209b3bc5\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"71a401ab460b1f98\",\"/knowledge-medium/src/utils/dialogs.js\":\"0a49be8f0ac348d6\",\"/knowledge-medium/src/utils/dom.js\":\"cadf3b6b66406c5c\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"37e6fe4118e725c7\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"03044476a05d598a\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"e9394833fcc605cd\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"96dcfe0bca189e61\",\"/knowledge-medium/src/utils/flipSlide.js\":\"6d580e8ab9c28843\",\"/knowledge-medium/src/utils/fnv1a.js\":\"12b79f44fb0d07f8\",\"/knowledge-medium/src/utils/formatBytes.js\":\"45c73caa4bcd9df6\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"52fbb7017652d589\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"4e75e4a018e43570\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"3d8b28b90848d348\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"5cec871f578ef8f0\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"088e2bfd78b0e05b\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"e1f8f2dd324ebd09\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"1f99d0913fbd5162\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"2d67f129517983c3\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"7fc1d1e24f50384d\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"b3f7ad4b9820d305\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"7786789da9d5a43c\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"20c5d96e53dd6e9b\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"34a84d4cb08b46f6\",\"/knowledge-medium/src/utils/markdownParser.js\":\"1c507987d35fb41c\",\"/knowledge-medium/src/utils/memoize.js\":\"4f459c7d2b5cb2b4\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"270fdcdfe33fef48\",\"/knowledge-medium/src/utils/nameList.js\":\"4264604f345bb994\",\"/knowledge-medium/src/utils/navigation.js\":\"836c1fec757e0472\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"bd5490834234237e\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"50f836d61eac37fa\",\"/knowledge-medium/src/utils/panelClearance.js\":\"d1d9e84832d90c6a\",\"/knowledge-medium/src/utils/panelHistory.js\":\"487466cd8437c0de\",\"/knowledge-medium/src/utils/panelLanes.js\":\"884ec591daf55ffc\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"1cb1ddecc1d85999\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"c960fd91a277a907\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"c1afab33f2e26b59\",\"/knowledge-medium/src/utils/platform.js\":\"46cca5fc3db9c163\",\"/knowledge-medium/src/utils/pluralize.js\":\"e763607ca7a4f3ba\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"529568b0a9436c3b\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"27b085f662bb16bd\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"863513a3b3bd5a54\",\"/knowledge-medium/src/utils/react.js\":\"701b5bd312d6d315\",\"/knowledge-medium/src/utils/relativeDate.js\":\"ddeaf15b744a653c\",\"/knowledge-medium/src/utils/relativeTime.js\":\"6ed9c5761e014c62\",\"/knowledge-medium/src/utils/renderScope.js\":\"b82dbd66678f4867\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"79d6210c3ed71c2d\",\"/knowledge-medium/src/utils/routing.js\":\"73bab7e01dfeba17\",\"/knowledge-medium/src/utils/safeMode.js\":\"e6183768b8c9facc\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"5531a357c340c246\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"059d2440f1e972c5\",\"/knowledge-medium/src/utils/selection.js\":\"68c4b9b14ec8aef6\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"790605cd5c004b2e\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"a5f6baa9dcac182e\",\"/knowledge-medium/src/utils/state.js\":\"602410ab7e60ff9e\",\"/knowledge-medium/src/utils/string.js\":\"56c31c6d210b5231\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"cb905304eeaee2eb\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"5b21dfc7f9cb9ef9\",\"/knowledge-medium/src/utils/toast.js\":\"65ce8580b16d4ee9\",\"/knowledge-medium/src/utils/toggleStore.js\":\"519b18bb1e610ace\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"1f98adbb55475ffe\",\"/knowledge-medium/src/utils/userActivity.js\":\"45f2167d6cc5eb90\",\"/knowledge-medium/src/utils/viewTransition.js\":\"0d5e070a1455aebc\",\"/knowledge-medium/src/utils/viewport.js\":\"0573760f54983904\",\"/knowledge-medium/src/utils/webLock.js\":\"6630ce9c70d6b4c6\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"e46b877488819c03\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"b84376dafe44bd6c\",\"/knowledge-medium/src/utils/zipArchive.js\":\"25865fc8cbbdcf4c\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"e48f0cc210db2ba4\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"52b31a528c87a0f4\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"e933a9f6ae55882a\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"64305da302ca753d\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"3912982c22cb9339\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"fd3607262b46c80a\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"34a9b846f3415d40\",\"/knowledge-medium/src/vendor/react-dom.js\":\"2633d80e115c24f5\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"df7edcbdfc026016\",\"/knowledge-medium/src/vendor/react.js\":\"62b49adb5a00c85d\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "2ce4c3287b25-e240f363",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"888c9ad7a661bb00\",\"/knowledge-medium/index.html\":\"888c9ad7a661bb00\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-DO1V8xhQ.js\":\"01b550b983e14994\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"0e306cf6792de0a9\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-B8X_K7UA.js\":\"2939a76902182a75\",\"/knowledge-medium/chunks/FacadeVFS-B8GQrNFn.js\":\"b79bfe16fd17bc1d\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CpdTsRpm.js\":\"3b66bba74f60ac46\",\"/knowledge-medium/chunks/MemoryVFS-DF63sJbN.js\":\"588453796ea3ed51\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CjSqaD3d.js\":\"fccd8aa4054eb51c\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CoBl13NI.js\":\"d7498ef4ecf4556c\",\"/knowledge-medium/chunks/Preview-tMvMGxKO.js\":\"1b1f42c208dc4130\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BdnlVBEO.js\":\"14b172abbe3bfa75\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-MJuGZU2w.js\":\"3cb8c2142920033f\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-9_IzQmd3.js\":\"d80afdcc59b0901d\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-De7XU8VT.js\":\"b1dbfe19b83ff0b4\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-B4xg5ePU.js\":\"f3148fe3760fefb4\",\"/knowledge-medium/chunks/react-BokbHQMl.js\":\"fe170b65727cd294\",\"/knowledge-medium/chunks/react-ByYsEPwk.js\":\"263bb3ecf99f219d\",\"/knowledge-medium/chunks/react-C1mbsRbX.js\":\"1a4f34e36eac88ae\",\"/knowledge-medium/chunks/react-ClvCKrFo.js\":\"74e183f333a58c13\",\"/knowledge-medium/chunks/react-CmeOAJcz.js\":\"9259b442a35a5430\",\"/knowledge-medium/chunks/react-DHcBaiM_.js\":\"038ea26dd2626ec6\",\"/knowledge-medium/chunks/react-DuhUMcgT.js\":\"0cb918e8bf06de1f\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DDRqnb4Q.js\":\"84ddac9bdb54b121\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CNPEm7FA.js\":\"ffdf07b61df46166\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BcfqywXD.js\":\"55915eb14a261ed5\",\"/knowledge-medium/chunks/server.browser-C6bL6-w5.js\":\"6ffd840c4c07e96b\",\"/knowledge-medium/chunks/textarea-B6T-rUjD.js\":\"dd20be4cd8dba446\",\"/knowledge-medium/chunks/ui-DUZcnTRu.js\":\"85514146cf3c8906\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"6100dfc8ffd018e9\",\"/knowledge-medium/src/appUpdate.js\":\"13066919d6d4a3f6\",\"/knowledge-medium/src/appVersion.js\":\"8c263cac38b1264e\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"2822b246424c1ec6\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"2ca3e1f80d1cdaec\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"7175c6f65d1c0389\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"c4de600c91c60a1c\",\"/knowledge-medium/src/components/BlockComponent.js\":\"eb25ae4e4f11553c\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"e3af327dad398872\",\"/knowledge-medium/src/components/BlockEditor.js\":\"0c4baee129c06f84\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"43ff1c64048beec7\",\"/knowledge-medium/src/components/BlockProperties.js\":\"43ab5f97f09c7af8\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"f79551560c58859c\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"3472d913e9a7bfe8\",\"/knowledge-medium/src/components/DividerHandle.js\":\"636ecac1bd0fd9a5\",\"/knowledge-medium/src/components/DraftEditor.js\":\"039341059bf5e394\",\"/knowledge-medium/src/components/GutterPill.js\":\"e59daa4cda7bb497\",\"/knowledge-medium/src/components/Header.js\":\"961e817a144c7293\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"72e66d47a0d587e5\",\"/knowledge-medium/src/components/Login.js\":\"40357f1d3c983aa9\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"0f608c030df678cd\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"3142c137df13bb98\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"0a153d82170463e5\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"c676179015725dec\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"e4186aa9a69d6e9a\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"f45f9b612b4c3317\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"fea0b9c37e558ea1\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"ec46d648ab46769c\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"db94f392ee4eaa67\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"66f78569bd08d361\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"16c1b30d0bfde8a2\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"e700e1f7e5f3e8a0\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"3d7b215d3e7a9645\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"ed096a778b521a1c\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"5f94c4d3614d1183\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"7f97f056f7db6ec5\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"c70a2d3da03dd2bf\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"d65874f803281ab7\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"ca76c7074a79ec42\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"1f44d2588d98d919\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"1ff5300872383108\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"9bc79b55f82eea92\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"3d54164fe86e8baf\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"0cecfd92464c27a0\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"3a2b1c99b5b82a0e\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"4ee653f0d8e3726a\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"4a38dd1a5241c06b\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"abd20ebf3f1c6957\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"c9637b0d459b9856\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"ab861f6e07116fb6\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"f509d450ac86e848\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"e98e85c25b187b18\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"e7df7f22a5a72c73\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"3646962ed9695856\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"ace56b0f4b0db844\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"cdf09e1db04bb24b\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"94de363164212b05\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"df9bf4627eb2dcde\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"095edf50ecc4d24d\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"fa1896acdfa9e338\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"75a9103610ee7850\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"08c0fbde80b36ceb\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"ef141a1a8114c1f4\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"daeb5246b5559d19\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"b7e1a8acb5da64c3\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"3d8d2bb15379e225\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"ca68fed5d5241e2f\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"67ad5ead19110b40\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"ba059b39e33df2f1\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"7111dd356b38293e\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"24e7735245a5f974\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"d859be29b4017513\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"fc0fafad12de1914\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"de2e25f193bb1ab1\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"efd158391b16be8d\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"47749c357f7a74f5\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"d8378c4716843d51\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"137d5433be60704d\",\"/knowledge-medium/src/components/ui/button.js\":\"9983eb4dff176907\",\"/knowledge-medium/src/components/ui/card.js\":\"0015605cd0cacfec\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"986c702371fb886b\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"d046f96285e2b79c\",\"/knowledge-medium/src/components/ui/command.js\":\"86042851aca88297\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"350828365ebb0834\",\"/knowledge-medium/src/components/ui/dialog.js\":\"3445c59357f08405\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"a9315a8e7a20406a\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"de7ac8b7ffd05156\",\"/knowledge-medium/src/components/ui/index.js\":\"2beb439e9a75cff5\",\"/knowledge-medium/src/components/ui/input.js\":\"6283531f04989b7a\",\"/knowledge-medium/src/components/ui/kbd.js\":\"88e73f174f09dc17\",\"/knowledge-medium/src/components/ui/label.js\":\"17962749ba1b918c\",\"/knowledge-medium/src/components/ui/textarea.js\":\"c77865b1168e7080\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"c02e7d05872df5e2\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"c2e7ea87a76a02ca\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"79fb7718f67a82cf\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"a8194dbb15c372c5\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"4e5b990615ff3d19\",\"/knowledge-medium/src/components/util/error.js\":\"7534bbb823455e8c\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"db5fafa176dfbbd6\",\"/knowledge-medium/src/components/util/suspense.js\":\"6893f532035df459\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"9566dab13722fdd3\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"e3db661f3572302e\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"0a8c085247f6a76c\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"1d27f76cb140c6ad\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"b8c5dc18531a86f5\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"9d48dd523f8da8a1\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"d640a46c515ddf8a\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"c3d642cc76b94cf9\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"66a7b3db091df8c6\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"cb41e4ae72b44b97\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"b0cd621931eef2fc\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"e104f9735e2c5015\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"5261b9856a4c2a72\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"9d3b9232ba870e13\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"16ac4b3f9929946f\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"59f019bd2f3a5375\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"09641f8a18481fa2\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"db572fbc9e865a59\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"f65d121a316631db\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"7d0b0c42c280f2e0\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"ad6d42c73c59e254\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"aea5807b1fce7f81\",\"/knowledge-medium/src/context/block.js\":\"b00b2d7bda39e3b8\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"777795cb8e2d49ae\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"66128ad5eac02887\",\"/knowledge-medium/src/context/repo.js\":\"4b72c177575f2895\",\"/knowledge-medium/src/data/aliasClaim.js\":\"62b94b3db65e1557\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"456682b1102e8a34\",\"/knowledge-medium/src/data/api/blockData.js\":\"a15bff9f8b50f167\",\"/knowledge-medium/src/data/api/blockType.js\":\"95b8a22a070d8f09\",\"/knowledge-medium/src/data/api/changeScope.js\":\"0751205c322eef2f\",\"/knowledge-medium/src/data/api/codecs.js\":\"a7da7ffb4dffbb6a\",\"/knowledge-medium/src/data/api/derivedData.js\":\"682686688bdebaad\",\"/knowledge-medium/src/data/api/errors.js\":\"68d99c7d6f373108\",\"/knowledge-medium/src/data/api/events.js\":\"71365fc046c3d499\",\"/knowledge-medium/src/data/api/handle.js\":\"070524f0dcafe30c\",\"/knowledge-medium/src/data/api/index.js\":\"56c863af59b79d92\",\"/knowledge-medium/src/data/api/mutator.js\":\"1e7ad6a1d26e9b76\",\"/knowledge-medium/src/data/api/processor.js\":\"90ae07527c3626f0\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"1f90accf61b8b7b3\",\"/knowledge-medium/src/data/api/query.js\":\"193a6e266eb94e9a\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"2a1f02ec502fbb2b\",\"/knowledge-medium/src/data/api/schema.js\":\"070524f0dcafe30c\",\"/knowledge-medium/src/data/api/tx.js\":\"070524f0dcafe30c\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"7da8ed8a5994392d\",\"/knowledge-medium/src/data/api/user.js\":\"ce73d9a20161b261\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"462b8335138369a6\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"255cbc097311cae5\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"51e0308f2c0ad842\",\"/knowledge-medium/src/data/block.js\":\"b1add26c0c621a27\",\"/knowledge-medium/src/data/blockCache.js\":\"d7c6fde236a75fb7\",\"/knowledge-medium/src/data/blockId.js\":\"e4b5ed9784df6bcc\",\"/knowledge-medium/src/data/blockLiveness.js\":\"9dd1dd0bc4ccb69f\",\"/knowledge-medium/src/data/blockMerge.js\":\"19be33cd3ea347e6\",\"/knowledge-medium/src/data/blockSchema.js\":\"77f608fe9902cedf\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"d86f5fc43e53a229\",\"/knowledge-medium/src/data/blockTypes.js\":\"5bbc71cc047e546b\",\"/knowledge-medium/src/data/childrenView.js\":\"b91ba36f24198eb6\",\"/knowledge-medium/src/data/clientContext.js\":\"6f8ccd5cdf90b60d\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"49e68fa4e2d1e0a3\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"f43bfd9cd6745877\",\"/knowledge-medium/src/data/derivedIds.js\":\"cbe91b3f9b8df9c0\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"1e8fe9e0a212952a\",\"/knowledge-medium/src/data/facetBridge.js\":\"d00130a9438da6a3\",\"/knowledge-medium/src/data/facets.js\":\"2c7736931de222e9\",\"/knowledge-medium/src/data/globalState.js\":\"539c61d6158aec0d\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"4d79594a4e5980c3\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"39dddef9b14f8651\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"a5d4821f101999d2\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"955fd122cc6464d0\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"871af75e589b588b\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"5e28c4994f99712a\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"864fee5c0a010846\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"5f740fe51269838b\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"fc4ea65084b0a4b1\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"5ccfc9a4a734104d\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"641c155af86347bc\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"5d447b679b7897f8\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"82a85bba45805e99\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"b99674d68d88c660\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"9e7eee5613738701\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"d9a9058315f53d2f\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"e1ae636d0f0c57d5\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"8004e77ae4fdc676\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"ecef589d07e09a68\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"909070722242f5c9\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"275b74fbb040909f\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"7dcfa178df17a97f\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"ef49b2fa4eeaa219\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"15f785488ac22af0\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"24e1dcab4c435dbd\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"db4916ef4711a499\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"21e023e14a16e69f\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"6dff893ce07aaa9d\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"a92e52d08b57ac31\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"17b5dc3d3b3b62fe\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"b481a50aa383185e\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"731b2dd6f5661db2\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"c87762f0c01fc356\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"46cb7112df334ddb\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"a4e3e30cce0a46ca\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"c83f8ad8481c832c\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"a544f328aae71022\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"4fe2d14474a2e4f2\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"eefd1bf2defc3ec6\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"6aa53dc15819a549\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"c8851ae927831466\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"937829c00783c012\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"11b19f7a7deddabc\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"0cf59e483c070929\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"4652fa6468acecae\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"a9a86bb7a0095926\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"d6dfa4cf7b378990\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"af8d12f44fcc6de3\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"92370e82eada9e77\",\"/knowledge-medium/src/data/invalidation.js\":\"56d4c1d66c6cb008\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"3ba0ab49a0cf0ad2\",\"/knowledge-medium/src/data/kernelPage.js\":\"2b1a78f09cf46af2\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"cd90c7c27c311c13\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"7c2fef077365bdc0\",\"/knowledge-medium/src/data/localDbStorage.js\":\"33482ac03e88ebe1\",\"/knowledge-medium/src/data/localDbVfs.js\":\"b57f4f2ca93ef09a\",\"/knowledge-medium/src/data/localSchema.js\":\"be2a6b9e8cbc6e26\",\"/knowledge-medium/src/data/maintenance.js\":\"c5f26a3cf906726a\",\"/knowledge-medium/src/data/mergeProperties.js\":\"6e0466c2c33ce639\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"ddc0956390582474\",\"/knowledge-medium/src/data/migrationsPage.js\":\"df94965deadb1c3a\",\"/knowledge-medium/src/data/mutators.js\":\"e24d78e988d3b2a9\",\"/knowledge-medium/src/data/orderKey.js\":\"42f73e63075715e1\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"29117c96711f4628\",\"/knowledge-medium/src/data/outlineSurface.js\":\"bd1fe29a6f53c71a\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"3969e4f1512d4734\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"a07d6e1fd566b532\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"57e623dc4d1a46d0\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"bff51226ca7cf720\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"cb48514eb08f9691\",\"/knowledge-medium/src/data/properties.js\":\"350ba5e2b5b42b81\",\"/knowledge-medium/src/data/propertiesPage.js\":\"9178487e4c97a286\",\"/knowledge-medium/src/data/propertyChildren.js\":\"f6da33613d7e3e43\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"8b9ebec9f6df322d\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"969e5fc9d162c715\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"5f7d5a567ed42b80\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"8ef3152d3c924855\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"8cdc4e77f0bc9c88\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"44ff24c919a74a6c\",\"/knowledge-medium/src/data/propertySeeds.js\":\"0ab87c6d1ab41b94\",\"/knowledge-medium/src/data/recentsPage.js\":\"40a0cc8beab3de91\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"5ddb10df53669908\",\"/knowledge-medium/src/data/referenceBlock.js\":\"9815473510b64763\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"70288da89ea900c0\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"4b6393d3bf677ab2\",\"/knowledge-medium/src/data/repo.js\":\"ed752383b2b27a2b\",\"/knowledge-medium/src/data/repoProvider.js\":\"8b1186394bd21f09\",\"/knowledge-medium/src/data/rowProperty.js\":\"40a7a401651051aa\",\"/knowledge-medium/src/data/searchFilter.js\":\"7ba489f448e14726\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"b9710a1191522df9\",\"/knowledge-medium/src/data/stateBlocks.js\":\"29255833f36abf2f\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"c5bea14e75753b3e\",\"/knowledge-medium/src/data/structuralInsert.js\":\"13453280df2c1d97\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"5cd70f366ee39a29\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"c6e648072103c0de\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"7a6ee88a9bd906ed\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"d301a9c8ff6b2c90\",\"/knowledge-medium/src/data/targets.js\":\"1a0fde346275554a\",\"/knowledge-medium/src/data/typeColors.js\":\"d4b9a180d1310aec\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"562a89a52f0af3cf\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"703e55d7f8b36c38\",\"/knowledge-medium/src/data/typeExtraction.js\":\"e6bd7d6950df22f0\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"4d8914d6db851e3f\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"1f1d88bfa39c252c\",\"/knowledge-medium/src/data/typeSeeds.js\":\"d3f26ebf7e42a866\",\"/knowledge-medium/src/data/typeTagger.js\":\"5739a13a62a38166\",\"/knowledge-medium/src/data/typedRecords.js\":\"6812c6f934c14eb5\",\"/knowledge-medium/src/data/typesPage.js\":\"796dac6c49a26421\",\"/knowledge-medium/src/data/userPrefs.js\":\"9e052135d29341ce\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f5fb6373258d909c\",\"/knowledge-medium/src/data/userTypesService.js\":\"1c2945ec4e01481b\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"6105cd41bdc95abd\",\"/knowledge-medium/src/data/visibleChildren.js\":\"522a3754c113ea33\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"035c09eb27b13b1b\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"14950f5f5b3443a6\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"73863e83a6f436b7\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"cbb117a6a863cd6b\",\"/knowledge-medium/src/data/workspaces.js\":\"0e1da66ab2c22389\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"0e3bcffac1d01ccd\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"1f6d9a88bcc8d155\",\"/knowledge-medium/src/editor/atTrigger.js\":\"bcf01d7dc3e3c86f\",\"/knowledge-medium/src/editor/autocomplete.js\":\"70079750aeaa9035\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"0c7e8d90f41fcfd3\",\"/knowledge-medium/src/editor/contentFlush.js\":\"64d83dfffe596951\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"3966dbdc7c937a68\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"0cb2521deffb727c\",\"/knowledge-medium/src/editor/insertImage.js\":\"8744c48e5c35e60c\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"80499c51f92bae30\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"322ecbac922d05bb\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"37221ea83d1f1e0f\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"e484aacea00f45e1\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"ebfd9649e7d51a0b\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"19f90d71888c18c9\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"489d8a4475d33c9c\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"7b0a3761c568cda9\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"a52744dd6d14066b\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"d31d1e78e6e8cb97\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"2125dbc89c9e8a5d\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"1e62d78cc83448ea\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"5b6f5f00d0477923\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"8c4a4f963448e708\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"baafcd34ac719007\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"7fc01c2335640954\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"b5edda46c67b956e\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"a39f373a503bc0e7\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"0481a8945a4484fe\",\"/knowledge-medium/src/extensions/core.js\":\"8ea0bf6901d124c9\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"4f763b10377ec64d\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"90254fe5dd2f0c89\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"2c620376ce4da684\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"2c48ec539334a654\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"6839db07ca8e4981\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"e00037bd8e703164\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"d8181f5c5e0a0c87\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"2450c3856d1e66f7\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"9bbfe377453498ec\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"ba6711b68b3c1d66\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"af082c0730649668\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"91bce22ea1d47579\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"ef25c1f37dc0e5b9\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"c340a7732d8918e1\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"2dca4233ed63f67b\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"5732376f53fd5f61\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"da4e03a130b00fd3\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"abbcef63d2261a7f\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"2c2d5eebba02eb49\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"ca9a6cb4fe7dc194\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"ccd0aad405ed3ba0\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"4d86b4ef25e6834c\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"2dd53323718734c1\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"f8b81f64a8fa95cb\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"6f41d3b6b3d5ed1a\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"b52a1acb8797870f\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"e07232ee52fe3a63\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"e02d49a39331bbe5\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"7073e2e1adfb2801\",\"/knowledge-medium/src/facets/facet.js\":\"01e3349440617042\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"02426596839a7a0e\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"81b1d04b6583201f\",\"/knowledge-medium/src/facets/togglable.js\":\"c98fc374b092c151\",\"/knowledge-medium/src/facets/variantFacet.js\":\"609c0ff3aba456f9\",\"/knowledge-medium/src/facets/verbFacet.js\":\"245ee73fc6915521\",\"/knowledge-medium/src/hooks/block.js\":\"f206691937006422\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"f21ec5653abb1936\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"70f7c3d7d77cfd84\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"cf1e948fe678aa55\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"3d67906c19f56b6a\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"35a61afee264c12e\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"ade757e15a302112\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"67f3e40500ed5419\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"1f267bb6b0375f44\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"f335f71da04097b2\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"dd31cc3fad58d343\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"fbf951708d9335bb\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"ca52be176c2a4c5c\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"2a549e692c40c8c9\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"3ac1a172f6dacba3\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"885f40d2f62085fd\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"a099aebc03328c23\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"5caccb29107c9506\",\"/knowledge-medium/src/lib/utils.js\":\"8a1ed41a1eebc572\",\"/knowledge-medium/src/main.js\":\"804421a8f09771e1\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"df3ea5344b5698c9\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"92190cd9e222ca4f\",\"/knowledge-medium/src/markdown/context.js\":\"32837f29fa4ab8c6\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"e79dc8786d47218b\",\"/knowledge-medium/src/markdown/extensions.js\":\"eab68807826fab97\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"dacd503592084071\",\"/knowledge-medium/src/minimal-editor.js\":\"151e406588926d9e\",\"/knowledge-medium/src/paste/armedCut.js\":\"55feb00c315056f8\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"1aee8246ba2f0d38\",\"/knowledge-medium/src/paste/clipboard.js\":\"39d05aecbb4dc75b\",\"/knowledge-medium/src/paste/decision.js\":\"2e1950ab4023ffe2\",\"/knowledge-medium/src/paste/operations.js\":\"1479c50561bd19cb\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"7da9ab3eb7e04035\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"ab2aa4637019249e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"589a880bddb2bd47\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"5d2a1b0673817282\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"90fc12697c38f184\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"86e78c5e2306ea54\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"3a78e7baa63da05d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"07072da2c100253a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"dfa1b4be7a630c6a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"06885e46e3d3d728\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"8f9966006858f450\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"fffad0369f8ca9d0\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"7317a43415481a31\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"bfdb2532f70c972f\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"a66e290f290b9c08\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"46b2d14bdb687a08\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"61b2a717bfe49191\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"2fbc641978225482\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"f41f6c940a5c939e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"f4c470e49c4be5d8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"6fb2edd171dd1982\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"fbcda744fefdae87\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"be35a896fb2539c2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"53a959400a018477\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"8a60320c0504623f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"eaf139ab2056d629\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1f44b99ec843b9fb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"2b8de95d7d1c5df5\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"def2e814977aff25\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"7880f56f3f8735dd\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"57a0a3b7b8158ef8\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"718c0416197cb0d4\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"10233f8e54af4010\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"4956a97adbe50b48\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"3505562f71244122\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"f4d6677698c4a0ff\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"06ad3bef5f6727ac\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"76ba444dee851ec9\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"3291be37b892123e\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"650623fa17b28792\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"b520b0cd9ad33c36\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"40dd41e65295ae7d\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"daa8f494c9a860f6\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"5da8f5b4cbcbd442\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"e5d45c283e4a6dc8\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"1779c24aa57fd935\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"b3ad16bd7884c812\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"cf1ae65c2b45d307\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"adbfcb132272b64f\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"d5e4cdd82b06d1d0\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"cd6b00f45ee68884\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"b6eb81b18ea43b31\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"45bcc2d2fb98acb8\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"162e0a92c03460c2\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"4bf5c578bdbfa948\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"08d267d0c995438d\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"91a7a5cf11722a72\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"bbeb22feede0b5d7\",\"/knowledge-medium/src/plugins/alias/index.js\":\"3fb5bde6319e2754\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"a9de8b4a2f514d9d\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"204561b3e489c290\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"67f2844c4c5c9c87\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"c297c32324a566a5\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"b9c91a8c3f66510f\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"0bd67548cced5755\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"84e279be0d9eb5ec\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"de0a60e1ebd13b11\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"207aafbe4ecc1d3a\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"4527718ff03c0973\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"48d681895b5efe1f\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"045ba3001a9a62a2\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"f2b7900101ac8058\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"f62252310cede5b9\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"37a64b367b835def\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"ddf482a8572fd939\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"f5a9ade9350a7d0c\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"e5ba314ab77700c1\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"4616b544f2eb8d14\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"4efc73577621d78a\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"c7cab39aa4b92795\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"f1a45f1259c789ce\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"5784879019e7c74b\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"24d95f1f2eaa7cb2\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"0bc9768884c1b00d\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"19012e4f469a80dc\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"edb881e207ff2a83\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"e1e1824cfde19b8d\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"612ae083a2a19592\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"4715befeb96db6c3\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"2b277bea03a8d0b3\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"923e5b551f88eabc\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"267aab9292029e48\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"efcbee398228b484\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"373b548735edf41c\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"2dcc472f4b3f616a\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"4af20534153defb9\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"5ab2dd69e93aa10e\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"6a5ced4b10745cf8\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"3cd6235d19f36f2d\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"efda0dd310977f9e\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"21f84ccd8039c772\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"3d798cbd65a093c5\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"d7fdf919ce51679b\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"79ff5ccc272df850\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"258fd8aaba54f54b\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"b0251ba6be6e5e04\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"dd12eb159e72edf7\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"32f369e048de7f43\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"c546d5f3287f4f9f\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"64647f358a9d07d0\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"44469df576f48aed\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"48f86c85dec62ebd\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"e1885f4805e36772\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"92a5162c64fb565d\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"9f1982392cfc5be7\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"d9295b0c5d055c14\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"b7d7fe4eaecb1703\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"72e668b07c2c8330\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"3197b01326b75c87\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"a64876123024ac67\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"89034d87bad103d5\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"ecfe30ba8a3805bd\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"f294af2a9edb2381\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"757f798a11c12b3f\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"ed60c9661c1cb524\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"6ca9a66bf669f3d7\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"a7bc125ab926d7e5\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"76e94788dbfafc05\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"8faf8b33a16a179e\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"2b73906c3bf0545b\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"8c9c0592af61f71c\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"93ed5db40c095117\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"4c5d0d6fd7d5a541\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"544bedc4707b88e6\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"89b80f36469c4b97\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"13ba85811157b314\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"1d114b0fa4f52082\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"ca72cb79fb0ba34b\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"b1cb300a72a402d6\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"8de4bf1e48ae177e\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"3e068257bcc77136\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"770d7d5fa4249bd1\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"fbe0a83b3012851b\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"a9b9e3a5dec6d4f0\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"572c4565d33311b8\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"1279464c4b2cae6e\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"3f4dadca005af8d9\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"870d92dc96df2b60\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"c64fb091af44dd61\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"870f36601cf07287\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"116f18de5414c48b\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"43f8d827d3a0568a\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"a4c8b8e15c41ba18\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"385e5e5940791032\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"aa301712f9577a8a\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"e1e437ebe1f5a987\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"c7f54a047fa062fe\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"49673e511c636ae4\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"61f6cbece0cc77af\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"3aa2ea2bbe002be0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"c6233d3e4647c407\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"8d4877ebc5f22447\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"2b709455a554e53c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"f32eba96eb326df6\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"6cb388fa767a84f1\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"2a01331a625edf25\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"665c73cdd46faad0\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"d0df0f597cf48e0a\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"570212d60cc5b76d\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"2a7a49da7947c9b8\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"420a8831d28ab2e6\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"ae547f1d30dd6b3c\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"1dd60f20625e3a31\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"6cb6e73757203620\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"cf37017320e6fc15\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"b5daa12559969319\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"2518bf9347384c3e\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"8c9fe3a1bf8dac1d\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"77f857b11bcd1ab6\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"f3db8f029c8ac3ed\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"56f2c1fd0195a543\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"ebf8b0bce14d916d\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"078f8ae80050a8bc\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"0efe1fa8bca2c7ea\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"2a0a9851aafa67de\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"2f10dc8149c228e6\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"c885fcd4b6d95771\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"51aea8f59ce79ca5\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"c6bcb9192a93cdbe\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"9cc401940e222b7e\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"aaf011a393a8da2e\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"5192f6249cd4fd66\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"3d094809fec59afd\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"bf9dfed529376152\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"e4c56fdab4163091\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"50949c778220fa1c\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"4c3ffdf8cec1ba9d\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"75fc7d602000274a\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"749501c481e892e3\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"e58faf2496ccd77a\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"2786cea936e8c28c\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"398af74098b0d760\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"a043168d9a375772\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"21b32e06ac720490\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"c0e5ac682af45d05\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"168f095d723dbb51\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"1b3e891a53f3a910\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"fc39958bc0f48529\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"3aacf7978b8232da\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"7e041ab23d41281f\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"3eedab900c6b5b95\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"edef7ff118fae802\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"112e9ed14f3ed238\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"5c0b76cb41ba64af\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"3ce891960057a962\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"0cfbc27aeaa2f254\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"6b040eae1d5152a6\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"27a8c61839ea1253\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"2f8576626f0b2fee\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"c6e29b93914ee036\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"79e5c444cbb43e88\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"622c4a0049a56825\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"fe36fc5cf64605b2\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"436e474f76b0f039\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"8a09073e16dfc3f8\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"122b1cc03f9da59b\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"717366bf24288265\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"b41adf4acc1d33da\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"47945ac6231bba31\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"65dc127a2c2d02c6\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"00f96f695a178e3a\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"77c21f0c00859f4c\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"70e2cf1e9205732e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"6e8286e9df012bc1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"cff3cc44bf43c52d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"86c59058182c7419\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"4def502af95f3661\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"15558876e02717be\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"24411f649b1f0e96\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"a41ca2338305edc3\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"aa06d21e4a3c450e\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"32d742372ed88fc9\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"1ead89f3f5f3931c\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"a137d60bb06c2bd3\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"0b572b5ef0f50ed8\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"d01078aa1dca2ae5\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"11588eff5407fc80\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"33e32fcaf7feb780\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"40f7826e8dfa573f\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"584d23c8f2f8b48a\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"8ca6d756060060c5\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"b52d807ffa768e3d\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"38008658e51bdb86\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"b5b963a012a7f027\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"c97576114ea1acae\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"051ac6ae58c4be51\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"e5775343e01704a7\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"aa8edb04a97c1259\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"a698c19d8b1c91c7\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"018d14b9baa13db4\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"9b5b16180d96d603\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"12cd10ce444ed0cc\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"32b10996c5210cf9\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"cdc89431a47b41a2\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"baad0939b1661ab7\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"27d212d5256adbd4\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"793861c5c21f034f\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"fd3d5553c1aea8d7\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"149db4d407e2de2a\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"6f3c0e2fed8b84bf\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"d991ed9d0c9cd997\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"abe2f0dbf7fc61b3\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"c218e9b8aed9bdf8\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"02e842579148b74d\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"f05fc71ea5431052\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"97dd34b2e41165b3\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"cda35513cb4a4d97\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"320cfcc7c3bd8a36\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"523fca9e711ba950\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"cc37ecfdbd52a3c9\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"19342db16248ad20\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"52e0734a56e1ae64\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"5e968fa518ca77c3\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"9ec8fa3164e094f0\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"79baccd5feb7f3c4\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"63aacfbb5d3f92c2\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7cb6114b7ec7a630\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"a59eab1686696250\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"433e6980a025e9c7\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"30cbe778156c52ea\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"9d692f3f66f079f5\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"575fdca998a29232\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"18accedaca7b8fed\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"fd70c563cdb319c6\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"e2b17b2b15de4beb\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"e979494fed1d85c6\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"343aab209c484de8\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"0c05f9623c229025\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f0ae5f57cd2ceba0\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"fd4cd947e51130d9\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"f5e0a2a794757228\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"380770553f069372\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"91ed2891260444b9\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"7d2ade8b23dd5707\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"28e469e438d99868\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"4c1c9437558b9023\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"638ba6566f6dd3f6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"60d365abe1aa4df1\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"86544263e1a0bbf8\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"871e7f21ad599579\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"dc1b81c7567456e9\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"486a1d45c73b8f90\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"5579f62f01038e3c\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"0640db17549165bc\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"af51f07f3f938057\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"ae9ddda1e4f9ec30\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"bfdc4098cba6f121\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"b0d35de3ea5cd7ad\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"039be8ae1a6a6146\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"8f0f6dbb8b2c61f1\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"171f7577a0636d71\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"fc63a80cdad50494\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"308134c92e99278d\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"ae32678494e9b51a\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"8722c21900f5aaae\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"5820575679131967\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"236a2a6279a0a9ce\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"72d67f7a0f16f7de\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"963f02b23bc69622\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"3f29cced9c110532\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"d5be11e883493a69\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"478b59ce8c4fe518\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"18fbd884897bfcad\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"efec67be5e19e029\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"9457c68b938a8ac3\",\"/knowledge-medium/src/plugins/geo/index.js\":\"5b07b175503ec6d3\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"e1b11a76e1d9969b\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"8cf2cc7b8c9d67f4\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"69bbf74c34ec8ecd\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"e44726ff225bae11\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"fe6deff0750d4d5e\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"919e4b1a39ef8a28\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"1b97c4728777897f\",\"/knowledge-medium/src/plugins/geo/query.js\":\"d2d2ff172b18f758\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"08372786edc1320e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"18eed753eaa08715\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"17db75ee42048187\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"cd7f82c1b154ebff\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"e95fdcda64509e75\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"b48c1dd2c302d927\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"90efd1170c314171\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"e9a21cdb44734f36\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"1fd06af1e44490a2\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"0502f2123778948d\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"416e516f282c5669\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"d9168caa9ddc9253\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"a6c52930ad76d468\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"d63049b03dbf953d\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"37bdb6f2a760daa9\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"a545824a9d602255\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"5e481fd6f9a41e32\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"bd926a795f3f3475\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"08c58ce40dc09527\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"09988698133ee9bf\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"1f7948b152bc99ef\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"981b1b801a99a1c3\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"21d8f261345c524f\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"99fc7b585005cd70\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"ef4d433ea955a5f3\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"3d351ff74a5804bd\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"4989276ae9175568\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"bc983c56e221088b\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"993174bcfed61ac2\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"e9846338572f21dd\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"1a52978eb99c7c0c\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"e36c64b40ecb6b71\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"d0e236bf00474810\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4ef849cb9b5e077b\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"80f0f2a1182d4ce8\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"b1cd4c3ec09051e1\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"b248c92b90db8fc2\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"827ecd033a369b1a\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"363db9079f96eaf2\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"2789eaf798f74f18\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"7fe97c8a0d5dc93b\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"571b4ce31166b4f3\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"370773fcc338f79c\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"b718b815baf974ac\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"3663eac72bd3dac5\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"1ad98e22b03b0473\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"ee86dbc7dd10f216\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"f1d5740621263d77\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"3fdbdafb214c8f82\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"27045ddc0de840a0\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"b22bcb2707a5a81e\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"4f7734f6614fc17a\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"54c3727146030549\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"19226f15dd8a27ca\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"04955a3034b1d723\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"dc2efe7b886f673c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"f73c5beda9ea03cd\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"253c008fb1e69796\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"86db2a604b4396bb\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ff41cb7f2c9aaf85\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"2d980074ba93ad2d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"229390c7888b68b0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"6d7de38e88d19552\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"ba9224a9ffa1711a\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"501dd59ab39f309b\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"eef5f46329bbb15f\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"7afd16bc266142f7\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"463c3a9edd27f223\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"4dfd4a519ac29165\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"6cdc845e5bb0816e\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"1f8ae6f3bad1f869\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"8bfdba3c48585de7\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"d75e46cc4dc417ef\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"ce1e103fbd4b0162\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"b3018e28c36b42ec\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"76ccfbce2f4cb418\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"8af32a223e66207e\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"d0e29043b70d3461\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"2c3fc89c06960414\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"9142bf6ef178e886\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"82c0db55deb53947\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"b55ac92e4e81e17c\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"b76b76d99642aad1\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"6d286a3010d4943e\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"4fb7e9228744e48d\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"81be9cad0f3b6621\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"36b88d2788912af3\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"17f6e919f3d06166\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"bdaa83336e84a4dc\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"a91cdc1972e0ada2\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"18da46196b8a928a\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"5edcbc3cceebacce\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"5ac6bdffe79b7470\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"fe62dd23085a8305\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"3b93ddd7b6386e44\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"3a23c915f1343459\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"3b06d1859ec53176\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"928db8ea818f314a\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"a72725341c675a9a\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"32491e2fe1813165\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"856a5ab64579305e\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"d21ca1bee0007599\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"842a42678c65b701\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"fabef2e7fabe5609\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"aee69d7c0c82d08a\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"066259a87ce06bc4\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"6bce4607e22c2f9c\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"7685129d1ed41168\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"639197e244a7cc9d\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"d0bfbf282d15d6c2\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"e68bba1af4602421\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"67d680db69ce0ace\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"d9278d1646553a2d\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"aece3ce72e3ec5ae\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"69ded8b1bc5214fc\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"2c1770509646923d\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"d52fc1eb1a395a1b\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"e0659fc8bc4b6c26\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"6a6b2ba71a22b418\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"1d8581440587ae02\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"daa9f22c5bfa0937\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"e17b29ac78da3d0b\",\"/knowledge-medium/src/plugins/recents/index.js\":\"07fb7c03333f687f\",\"/knowledge-medium/src/plugins/recents/target.js\":\"b72c5e0e18c3e0f2\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"e7f1960b415aeb37\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"4e1d5d50ff268789\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"8164fd01d5acd1f9\",\"/knowledge-medium/src/plugins/references/index.js\":\"cfd5290907ab1a7c\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"6927d4d68755ac59\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"658ad9008265f001\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"8a6efb2750ab298d\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"6cb41c9e707ef24b\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"85c436129aaaba32\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"6c8423533d704a6d\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"1b25f81a253776d6\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"b8e6237a4d6b1492\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b71048f5a3cfc227\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"2d00396abfdfad76\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"167127a640fd45e3\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"016b0ab62dee5384\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"02ab22b940966cc3\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"1fb26f14669697d5\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"e38749f9192f1f49\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"189ae898c86c29f3\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"1782ed470bd8393a\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"708585d1199bfc66\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"4335e84e77bcb4d2\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"183797575789d136\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"47a416952326b4ba\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"205fd96a17d53a9f\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"aac17995d15455a4\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"60324d8d80b029b9\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"2ca4e72ee0d0c189\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"f004c8f0dc5ebcb0\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"af74d3f4406ad9ff\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"c1ec0376ae4c88bb\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"4d7ba27139175f38\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"e2f2e49c98225eea\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"66e661165078515d\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"46f7b8675f930abf\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"b8aad9fafc73f715\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"e6455a849c2bb704\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"8c8c2c2ff90a1dd8\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"08881edd44b1a2dc\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"39e7d9c799e07816\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"88d5055804cddb0f\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"cfe036a10bad4ea2\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"a53066cacfd38397\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"ebd1e63c1fd88662\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"56690eab944c1757\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"edbae01a2fcefa10\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"c62fc5c1da9f9225\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"c35e16f0146251ad\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"8502bc0f5e38263a\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"fdc87ad1e8c44805\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"cbcaa476215224bc\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"853d54540f057292\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"558adbce301fe70a\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"645d42d97244d064\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"359ce65c9e8813fa\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"e089c1c948d1d3cf\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"ddf9af7a4eb6a675\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"66ffff78c8e65c89\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"eeac3b5b2f292a81\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"990b4c5adf4a0269\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"21b0eb590965e5ba\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"e1e61f9228d4beb0\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"791ea38d6d71f3b3\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"29cd3eee417f7fda\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"1ec29cd4392af017\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"c17ca99409f1da46\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"a0956f40db815bdb\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"0f56dcb69a8cbe37\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"58649420eef01358\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"93953fb0ec7a3864\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"80b8de77d4750662\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"2d390c08c884b1b8\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"bb6165562a8c04ac\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"f13e2f867eed9c0c\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"e302c531729f945b\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"72d8d1c1146133bd\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"bb5b9af023cea386\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"14a373c6e500f33f\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"6d8c61afc4f3e71d\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"7f1859771f96d5b3\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"a13b43f3e19a0c3d\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"4a4c7b4e00dcf6ff\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"332e56124eb4b927\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"66a4fa4337b645d5\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"0e35e8906dbcb2e1\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"65e96373024fcb1f\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"d963a2db065ed623\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"09fa1c38b3deb4e8\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"a5d86954ff55871c\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"8bec8ffdb5c2ea52\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"49b3eb172b6ee2d6\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"3605df3f05d4839c\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"3573dc35669c0a20\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"5cf7d6b6032127bc\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"4073cfb41d881714\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"872435d7b3d74d8c\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"16c1ffa0a432e2b5\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"9fe2e0f2da5faeda\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"1209e0245d571628\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"9542098746c5014b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"6648428f74dbe2d8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"770650b884fd942c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"a787cb02da26611e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"7a8971f46eaae3d4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"d64fec4806f8d310\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"537007ebf7fdf8f4\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"53adad935e6e3647\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"5685668d7c9cf8d9\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"9887f5c376fd367a\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"667ee1566c628704\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"b96b0b49bb369438\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"0ddbe15a11b0735e\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"46235920c4e186d6\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"7a112ff7fc6eb598\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"0702e508847e5f8d\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"256a60205a1143e4\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"7066668d5f9d0500\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"18ec184e735247ce\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"bf0047ed19c046dd\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"5400d58f3d97b828\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"f290f177d942078b\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"6b11e5cbc00446ba\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"96ba4c2e2c59e302\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"86d09e1e62dac185\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"c499781cbcce21ca\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"5428c874668c0662\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"9f55c13612b6989a\",\"/knowledge-medium/src/plugins/tables/index.js\":\"46993ace3812e705\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"6ea6d45b2a672707\",\"/knowledge-medium/src/plugins/tables/model.js\":\"18172107191b3178\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"17fc04ad44026442\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"3912d0ba2dcc0671\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"9a52c29433bc7c5c\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"72538c9e3e0abc68\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"39f9f65e6c7cd2fe\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"edc1c142e0e5dfcb\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"c34a900a190eed66\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"69ccb64c1d834cc2\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"dba205af59bf2459\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"52ca8c54bac961e9\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"87f9aef81ddd1333\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"95f05d60d48ddc5c\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"729210e1b3f7d5d0\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"621996d5fa8a0d7e\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"349606288c657cfc\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"a00421ba49774bd2\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"3621780f5f8ed694\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"0bb0322c4a221019\",\"/knowledge-medium/src/plugins/todo/index.js\":\"72757f82abed4355\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"9b4fd7d46650ac86\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"929c27fd96b617d5\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"79aea144870dbd38\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"82f59693dd13d431\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"5114eca3a8c64d94\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"fc26720cbcc430af\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"582ad37e89171a6c\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"60898a5f6a43ccff\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"a7b913a7bac9bcb5\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"fa1f5e66d087feea\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"ac1855c0a436f619\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"043444b0249f5fef\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"b684010102598871\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"c43da724672b7c2e\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"a7f383af267df914\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"0a38bb191deddd35\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"145e7d42aa48bb8b\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"9791bea354017c24\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"13e4d57aa275d24c\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"3b963667cf18515b\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"814d1e027df5d2a9\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"528891d256b18ca0\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"bafb3caebea43813\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"03b122baa272b7bd\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"22667e1978039a4d\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"95bed3602967ed2f\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"5bcf1fc25fb0404a\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"cabb7ff678b406e4\",\"/knowledge-medium/src/registerServiceWorker.js\":\"b616115e587010e9\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"f2a4d2f4664d13df\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"1c3763419f6406b9\",\"/knowledge-medium/src/services/authStorage.js\":\"178f3f62c89f67c4\",\"/knowledge-medium/src/services/powersync.js\":\"3ad868088b866416\",\"/knowledge-medium/src/services/supabase.js\":\"6b344ff884736b67\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"71a0e73ccfdfaa20\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"79def878b458778c\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"69b28f0d2d75e2e8\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"77d856d6f85172a1\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"6b765bb7ae71a067\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"e5f0dfc2333ea7f9\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"272d46bf90b5bc4b\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"ca7cf8486eae009d\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"38d3c9f769f6a84c\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"8a319f649a360fff\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"cc6910295b11de01\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"32888f0a62a5b11c\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"8af5375cadbb9bfe\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"5529859be741b3c2\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"b90be7a9cbe5b2f5\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"0094039cb59b38ca\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"351216b4ebf871ee\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"eed16c7340214b7a\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"dbc8dbbb08996ef9\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"c079d717016f92a2\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"5bd63976a4f4f983\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"8ebf03e9f1dd7e13\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"838a4fba30620ae0\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"7f3bd50298b2f1fd\",\"/knowledge-medium/src/shortcuts/types.js\":\"d1f5f56158c93755\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"1ac9b9f16c02dcda\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"3eb1f1b4ad0df191\",\"/knowledge-medium/src/shortcuts/utils.js\":\"e976f3d6d789953c\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"80e98c610a9b4afd\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"ef255dcde6ed807e\",\"/knowledge-medium/src/sync/byteTransform.js\":\"a0f1283cd3f9f7ce\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"421fe266a1329956\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"5f1cb9d5b8396da0\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"635084dae16b15fa\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"3586bf1a2abe41c1\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"e3c837096cc3f4c7\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"cf4a6bd097d7c62a\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"753aeeb1e29afee6\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"4a2c84b3f48d87bd\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"01ecbf5e2e445442\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"f4fc811f1964c12f\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"4a44c319d40c1b26\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"ee2dbe88db5d74b6\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"69cb1cae7ef03d5b\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"df351b9e9c1223b6\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"219c0447ba7e6687\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"62b859ecb1bed164\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"dc6a7b235d7525b0\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"e2b85861bc278ace\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"001fefa3c50bc6d0\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"91c0e6d9569af7b7\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"9a19bfd126ae812f\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"dd94f76eb335611d\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"b1022d7dc5f399d9\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"aca3cecdb4c2a63c\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"e5a2de9fabb55f6c\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"918f71728cb1c5e4\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"cc8844927e44d8c3\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"36b66fea79257824\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"b56d0664883d9dee\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"18b8055015818926\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"88a5de373c96cd39\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"173359d41bf6cdb0\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"850ea501fef3fa4e\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"b0ef1fc910170d5c\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"a9794acbafcfc909\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"13f7d4323b481a01\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"82dd9711fd801380\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"c39e42e7e7e889b5\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"38beac4ddd78609b\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"ccc6828a566699d6\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"dcd8a89fdb10512b\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"765328686d0c72ea\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"6b5c9276ab6ba77d\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"5410ee4474a619cb\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"71acb94e74baf3d5\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"4ea13036b54c7a86\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"343bf5746a0da0f3\",\"/knowledge-medium/src/sync/transform.js\":\"a23fec90fdb5b9c8\",\"/knowledge-medium/src/themeBootDefaults.js\":\"2431ce4c72404cda\",\"/knowledge-medium/src/types.js\":\"8302a9a63e68342f\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"0754069d0793be26\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"15d0850a5614b4bc\",\"/knowledge-medium/src/utils/array.js\":\"1337e2c0a9e850af\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"8a928a0042285b02\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"3c33996f17a2a3c3\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"0e2cb6ba66b9f583\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"a849e0f7d6c2c622\",\"/knowledge-medium/src/utils/callbackSet.js\":\"1ebd7771064f2f5b\",\"/knowledge-medium/src/utils/clientId.js\":\"f5b2ae363f935ad5\",\"/knowledge-medium/src/utils/codemirror.js\":\"e118d19553f3ded7\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"e71c3348fd587206\",\"/knowledge-medium/src/utils/copy.js\":\"ab94296de8c19f0f\",\"/knowledge-medium/src/utils/dailyPage.js\":\"598ab56ba875e168\",\"/knowledge-medium/src/utils/dbForensics.js\":\"cc05dcc26b224e50\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"c18eef2aa75ae7fa\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"dc13d2cc1e05d857\",\"/knowledge-medium/src/utils/dialogs.js\":\"07480452dcf3acb2\",\"/knowledge-medium/src/utils/dom.js\":\"174095e5e22f20af\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"8a9746b583762274\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"7ad9e80984168f41\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"f6794c484823e51c\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"b35092ed8f7fb934\",\"/knowledge-medium/src/utils/flipSlide.js\":\"d9c887fad0a0c7dd\",\"/knowledge-medium/src/utils/fnv1a.js\":\"0b10f08349092346\",\"/knowledge-medium/src/utils/formatBytes.js\":\"9cdabccf06265ab7\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"9d42d8ab71424729\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"87b12b92d016a813\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"49859baffa3102e1\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"3b15a163432b6ec6\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"2498ae74e41b46ba\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"1dc9fd7553fec837\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"d2e2c2bcd231030a\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"4d1fab273bb53a95\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"e18112e85b611192\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"d45c8e9a26ce2c17\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"01b2ef72d88cf1a2\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"0aaacca7564aaa66\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"81f493692020e1cf\",\"/knowledge-medium/src/utils/markdownParser.js\":\"7d593658f73acd5e\",\"/knowledge-medium/src/utils/memoize.js\":\"b1b75f4c5c15b936\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"9e83871c3684886e\",\"/knowledge-medium/src/utils/nameList.js\":\"94c341cefbb4abaa\",\"/knowledge-medium/src/utils/navigation.js\":\"d5e91785ed6a64e9\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"0ec6e303e888c72c\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"16c256d8c90d0d40\",\"/knowledge-medium/src/utils/panelClearance.js\":\"a2ec927c900dd75c\",\"/knowledge-medium/src/utils/panelHistory.js\":\"7cc885c5ac5b9c8d\",\"/knowledge-medium/src/utils/panelLanes.js\":\"79c2ffe0fc1c18f5\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"ff0803b039c5e19f\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"86478fdb27359ab1\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"1988d764312dfbf1\",\"/knowledge-medium/src/utils/platform.js\":\"1f5097aa46eb1fb9\",\"/knowledge-medium/src/utils/pluralize.js\":\"c9dac8bf013e9643\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"91a186b2280602d1\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"014e51384d0f7f89\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"16d295dfbdc38b85\",\"/knowledge-medium/src/utils/react.js\":\"e2f8e4c1d00d4f0c\",\"/knowledge-medium/src/utils/relativeDate.js\":\"cba8c773d42212bf\",\"/knowledge-medium/src/utils/relativeTime.js\":\"c5254f4e8df91bd8\",\"/knowledge-medium/src/utils/renderScope.js\":\"68893edce2fca1a7\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"25d63c74f625dfb3\",\"/knowledge-medium/src/utils/routing.js\":\"5d20b1be310db8e4\",\"/knowledge-medium/src/utils/safeMode.js\":\"e563c781288f0dca\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"7a9022d4ec620339\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"1105a073d22036c7\",\"/knowledge-medium/src/utils/selection.js\":\"4060df4f5e71c161\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"4c7bcf3a751fbc5d\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"bac41b1e1bf29cf7\",\"/knowledge-medium/src/utils/state.js\":\"a0f70b72e3801791\",\"/knowledge-medium/src/utils/string.js\":\"0f1d463e439113dd\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"53766db619d97f5c\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"48c5e5acaa4e2d1d\",\"/knowledge-medium/src/utils/toast.js\":\"3bd733eba612256f\",\"/knowledge-medium/src/utils/toggleStore.js\":\"01bec44602fea98d\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"82e36db4097c42c3\",\"/knowledge-medium/src/utils/userActivity.js\":\"b9734a1842179db4\",\"/knowledge-medium/src/utils/viewTransition.js\":\"88585010041be9a2\",\"/knowledge-medium/src/utils/viewport.js\":\"ccb10bee151242f1\",\"/knowledge-medium/src/utils/webLock.js\":\"4723b4845dcf0594\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"d07c6b9f1724bb0f\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"36a0646c0510fd5c\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"7b46655e5a37e45a\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"03072d976247a9e1\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"85240ce8a3105cc0\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"0253d41a905aa9c4\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"89943b6f0ace5fa1\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"498863c64a95044f\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"ea722d5913aa9ee5\",\"/knowledge-medium/src/vendor/react-dom.js\":\"5575041fc1f3f868\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"ae7f87c8dfac5885\",\"/knowledge-medium/src/vendor/react.js\":\"869d2a6c18ae8363\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

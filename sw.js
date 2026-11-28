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
		buildId: "053f49a3c7eb-04db7025",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"80048d4e3f51ed4c\",\"/knowledge-medium/index.html\":\"80048d4e3f51ed4c\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/assets/FacadeVFS-DLOcWWwL.js\":\"850f219ddf073864\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CCl0iEyf.js\":\"ecd1e7572ee8d153\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-Be4CRYBm.js\":\"a633cf7f9b8d8a9a\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-FAfYH73i.js\":\"324fd1561032e314\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-CJukevrm.js\":\"d59ac76f230c8a24\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"6529b9434fc63d02\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-yWk54ani.js\":\"9ab0e61c1c5c42e4\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-Con1Z1Ef.js\":\"096bef330ba5142a\",\"/knowledge-medium/assets/MemoryVFS-B3TIXXid.js\":\"074188e1e97c44a2\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BwAusJ0P.js\":\"bce25d5efa9929c6\",\"/knowledge-medium/chunks/FacadeVFS-BY29T0CL.js\":\"6ebe56f0107e2290\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-B469ugV9.js\":\"b73115ccb704bfcd\",\"/knowledge-medium/chunks/MemoryVFS-CvOI5gYO.js\":\"6b4d85d97726c818\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-ChRQ5UNz.js\":\"1c3c9f59b18f8ed8\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BvmNsvOq.js\":\"ce0f74f599023c28\",\"/knowledge-medium/chunks/Preview-Doi4ffUP.js\":\"3a3b45e0981e64c0\",\"/knowledge-medium/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/chunks/card-45FKeEYi.js\":\"a7fd1d50d7cc7d39\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-CQUCc8Sk.js\":\"2480d47abe44b384\",\"/knowledge-medium/chunks/freezeExtensionImports-CxrqkX9O.js\":\"c2a02c9d3a9953d0\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BfF3t3-R.js\":\"69e8d8ad9d4fa51e\",\"/knowledge-medium/chunks/react-BlGBFYcY.js\":\"28f13214571fca67\",\"/knowledge-medium/chunks/react-D4JyefMl.js\":\"74cc0230e8238d88\",\"/knowledge-medium/chunks/react-DPaZIWKZ.js\":\"872bdaa5b24ad379\",\"/knowledge-medium/chunks/react-DYtoLVsT.js\":\"6037f4828e07df65\",\"/knowledge-medium/chunks/react-Dm4CDEAr.js\":\"2ede844c2e12b59d\",\"/knowledge-medium/chunks/react-DwUvAPTL.js\":\"e41b32e7ca2abb67\",\"/knowledge-medium/chunks/react-IM39z4yA.js\":\"1bc5d102f7ebafed\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DN6PdpFA.js\":\"01d153a6da2a2595\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CAoOyJAc.js\":\"9e53c8ed56a9e92b\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BgDLQHqU.js\":\"aafd595e837d68e9\",\"/knowledge-medium/chunks/server.browser-CDyG2Nw1.js\":\"267c0a6d23da461d\",\"/knowledge-medium/chunks/textarea-B8Meu12l.js\":\"f86e23774c8a9bb2\",\"/knowledge-medium/chunks/ui-CIlQ7S43.js\":\"bfab34c82a892710\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"cdfa2f48b722ff48\",\"/knowledge-medium/src/appUpdate.js\":\"3927116451228c18\",\"/knowledge-medium/src/appVersion.js\":\"1387316783641159\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"f22cf69fa5ab42c4\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"07cd4585e3de1538\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"f1acf69097ab931c\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"6d3975e675f502f8\",\"/knowledge-medium/src/components/BlockComponent.js\":\"c9d344cda8f7ced2\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"dc01e703915ab829\",\"/knowledge-medium/src/components/BlockEditor.js\":\"29b457d0598293c2\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"84c0bd0628d5d15c\",\"/knowledge-medium/src/components/BlockProperties.js\":\"b62f97de8bb182b2\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"ee5e07f7d051f234\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"5727b74b551e76e4\",\"/knowledge-medium/src/components/DividerHandle.js\":\"548629b8df0e3a0a\",\"/knowledge-medium/src/components/DraftEditor.js\":\"164460f395b92581\",\"/knowledge-medium/src/components/GutterPill.js\":\"2e86f6b273a0339a\",\"/knowledge-medium/src/components/Header.js\":\"0de893a27b81ddda\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"c66a1734d2c4ea1e\",\"/knowledge-medium/src/components/Login.js\":\"68c51d541c87ffa4\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"4c3b56bd4e179244\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"70694d747e9096f3\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"be13c11cf2a027ef\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"4e010c51362a905d\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"bc9247c8d8b801e8\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"2dba2aacfbf34576\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"7b3c01ed0aa5083b\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"9efb89ce8a0d9495\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"39db541bcb0307bb\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"9bf4614f27c769a5\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"346d31dc95c15467\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"d360aa1cb2c78f9c\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"5babc9b332c86031\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"5db25cccf4fae352\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"80531964074d5987\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"5f62e913cba3bd1c\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"9fd32497a5fa97a0\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"19ae5c1418b459b8\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"748b1a728a5b3dbb\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"c06c10128f700459\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"ec975dc60b13eb39\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"ce5c49c799f92809\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"42f9465cafe80982\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"f0be059e1e0310f5\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"a536e4e77cd5d4bc\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"d0d8753676f101e1\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"61d156c090afa032\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"68c2c42aceb21068\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"a23d8e413fc9bdd6\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"61302efd5e0d4937\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"514d06fac3b004f0\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"82460fa1968e291a\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"bfe4f7abc0a1ecf3\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"994da304999a3e2a\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"9710f5a7721d3556\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"67d8b7826348f5a1\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"30a6041f9f8a419c\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"da0a3df87ff6a28a\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"03fc1209a949acdd\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"ee6fc315aac02a15\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"290ff3eb2ae8d260\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"f57f46ae1b9ad816\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"a02f34a9973b7c44\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"64865707d0567050\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"2f3a22e87f31f76f\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"472a33e328484d55\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"e5447e2222951570\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"2fc5c7a8ffe7ec4a\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"b25a04d2596aeb32\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e172ffa97d1fb24c\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"14021fa35ac26cf8\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"39b7817912e1a859\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"fe3c8ccb1183010e\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"1eefdb00a851cdad\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"bf9b7fafbf34dc85\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"352cf00718724e3c\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"7eb81d6c69dbcd53\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"b338d9547ec66834\",\"/knowledge-medium/src/components/ui/button.js\":\"9b531fbad3112f10\",\"/knowledge-medium/src/components/ui/card.js\":\"3a54d67521e3c785\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"8b905cd852553cac\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"df98b1207565fcdd\",\"/knowledge-medium/src/components/ui/command.js\":\"b5b9adf98fe01588\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"de6d092cba3db245\",\"/knowledge-medium/src/components/ui/dialog.js\":\"a0bc7ec6a133af78\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"1dcd2ce861faf9b2\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"de4e4f118d718db9\",\"/knowledge-medium/src/components/ui/index.js\":\"d091dd1b7e8138b4\",\"/knowledge-medium/src/components/ui/input.js\":\"6fd508287338d0be\",\"/knowledge-medium/src/components/ui/kbd.js\":\"3c1b31228783c5bb\",\"/knowledge-medium/src/components/ui/label.js\":\"2a97497bca2dadfa\",\"/knowledge-medium/src/components/ui/textarea.js\":\"d4cc6e158acd4c0f\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"dfe5dbe9c5aab653\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"44f0e7c135cd3649\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"ae1713cbb1e56731\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"aee303dd00d386d4\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"86a138857f8c05d8\",\"/knowledge-medium/src/components/util/error.js\":\"86e9108fb19ce5aa\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"0421be9683586e31\",\"/knowledge-medium/src/components/util/suspense.js\":\"00aa8d12599bc3a7\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"480a36d679394190\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"31f454f3c5e59926\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"d2944336653ea31b\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"a8e76eb5b99fa55a\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"256539ddf4e7a18f\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"daac27bf46d263d9\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"d8584a6295a4ac49\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"e0b02dcf9b0bae07\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"1caa14cc711ef2d3\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"70b94bb6ab13aeda\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"dc0af701ca530c56\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"4bdb627edd4546c8\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"6f6da6154f9bf944\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"ad6c73967f86c3af\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"d989e49bf404ded2\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"69d5ac63fadb9a41\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"fc09391892e15241\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"00fc69205dc6cb61\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"45ebe1858b0e737f\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"8e4fcc624a63f1f6\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"a8096840f3dcf444\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"e938fa2171fe1a2a\",\"/knowledge-medium/src/context/block.js\":\"8e5f02845e7d5c0f\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"5b7ff9f1d336665d\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"08f72b9658fae574\",\"/knowledge-medium/src/context/repo.js\":\"ead239ee65661692\",\"/knowledge-medium/src/data/aliasClaim.js\":\"fa6bdc514d31bc7e\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"7c325f3ecdf36a22\",\"/knowledge-medium/src/data/api/blockData.js\":\"4250d3ad7caf5328\",\"/knowledge-medium/src/data/api/blockType.js\":\"bace103fbc873f48\",\"/knowledge-medium/src/data/api/changeScope.js\":\"55a05ef95f9b0ec3\",\"/knowledge-medium/src/data/api/codecs.js\":\"169f9148d9719249\",\"/knowledge-medium/src/data/api/derivedData.js\":\"07d5238b89a90c13\",\"/knowledge-medium/src/data/api/errors.js\":\"9c2d7334899ab7b6\",\"/knowledge-medium/src/data/api/events.js\":\"f43fdfdfff0130f1\",\"/knowledge-medium/src/data/api/handle.js\":\"aca0acc68269b054\",\"/knowledge-medium/src/data/api/index.js\":\"6c9fc84766018eaa\",\"/knowledge-medium/src/data/api/mutator.js\":\"5f0c1dbfe9e9d8ae\",\"/knowledge-medium/src/data/api/processor.js\":\"90f39a2fe63377fb\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"a8878156dd44feda\",\"/knowledge-medium/src/data/api/query.js\":\"3e0d165754a88a53\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"a7beefa4ba591d90\",\"/knowledge-medium/src/data/api/schema.js\":\"aca0acc68269b054\",\"/knowledge-medium/src/data/api/tx.js\":\"aca0acc68269b054\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"31ce691fd6eb4e81\",\"/knowledge-medium/src/data/api/user.js\":\"8e6e94d467600f7f\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"55bdbbcce640aea9\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"6c606a01888222ab\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"ea7b897c5a934eca\",\"/knowledge-medium/src/data/block.js\":\"b74a948959ef9832\",\"/knowledge-medium/src/data/blockCache.js\":\"0c1f49482ee8e4b8\",\"/knowledge-medium/src/data/blockId.js\":\"24a61793cd6e1739\",\"/knowledge-medium/src/data/blockLiveness.js\":\"44510af3755ddabe\",\"/knowledge-medium/src/data/blockMerge.js\":\"3ecceb1660ab356d\",\"/knowledge-medium/src/data/blockSchema.js\":\"3e86dcd052f3603f\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"af0704f9db59bad1\",\"/knowledge-medium/src/data/blockTypes.js\":\"22247458a50c9ea7\",\"/knowledge-medium/src/data/childrenView.js\":\"d3f624017b6748a5\",\"/knowledge-medium/src/data/clientContext.js\":\"ed1da0053e045975\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"fd8355359c956bd4\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"d796446641c41a6f\",\"/knowledge-medium/src/data/derivedIds.js\":\"54cd6ea4a074f881\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"a32eef8ae8ec80b3\",\"/knowledge-medium/src/data/facetBridge.js\":\"c7ed0d777ff18ff8\",\"/knowledge-medium/src/data/facets.js\":\"f004ac62125668a2\",\"/knowledge-medium/src/data/globalState.js\":\"779728e70b0632c8\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"41809b2b525b18a9\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"f6acde3fb27555c3\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"cc1974ca5e4fb3c9\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"e0a93f3d7f525b76\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"49fdbf4ffb199f05\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"b828b060481286ac\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"0c460644512e4d6e\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"17287a62eb9a0551\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"d931b69a23a7c700\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"9fcf6937183855dd\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"5600c30e0ff15113\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"e70f6c1c6ebd70c2\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"0c73bd4b97df771c\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"68b51bce9501d81b\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"66db6ecf49e9a68a\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"49ef247ad472e6f5\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"f11c403e2d3a6818\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"bae6a63f3b121759\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"4fa26dc96ec095f8\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"814a339396b2a4f3\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"b0e2780919a3b386\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"2a608a27968c4a07\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"66cd84070645bf45\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"1515de0475b290b2\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"37dd6644865673ef\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"4a2a0146dbe6cb54\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"39a45783d86fdde2\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"9c5d8092124b1700\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"9900be4799db8fe7\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"85cba6d46b4e7256\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"84dcabeb21bd6acc\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"65fa412c22013591\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"cd4df469c4e4daa4\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"1ae73f9374a85ca6\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"b9582af2d3fd6b02\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"3dd8360eb41431e8\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"96432b63325accec\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"bc1ea9de57328e8b\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"2a7bd61cfe7b7213\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"1e0022a958c4261e\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"81b04d00b21b8bdb\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"a4fb327f7faeb922\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"e8380e6d9315a820\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"3a3b07b049b53c59\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"36bf975b7ebea2af\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"a04975741e287c79\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"1c5b82419f6eea23\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"326ffe4cf76673e1\",\"/knowledge-medium/src/data/invalidation.js\":\"78e2978b844ae866\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"ee2f1d5bdf141f47\",\"/knowledge-medium/src/data/kernelPage.js\":\"c6113c765e68f49c\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"cd26018eef73dead\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"d0ae81a0c903f754\",\"/knowledge-medium/src/data/localDbStorage.js\":\"9e9cb2984b5da273\",\"/knowledge-medium/src/data/localDbVfs.js\":\"5a67d76e70832c87\",\"/knowledge-medium/src/data/localSchema.js\":\"6dd26399aec50404\",\"/knowledge-medium/src/data/maintenance.js\":\"c51c46ffa6bc3a17\",\"/knowledge-medium/src/data/mergeProperties.js\":\"b5c1966a2107bfe4\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"36bcb8acc576c5ed\",\"/knowledge-medium/src/data/migrationsPage.js\":\"315cab9b21ed2c48\",\"/knowledge-medium/src/data/mutators.js\":\"2f42937576918e6d\",\"/knowledge-medium/src/data/orderKey.js\":\"b7ed2f25d8885e26\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"8033ef1378899f51\",\"/knowledge-medium/src/data/outlineSurface.js\":\"17b0a95b5dd101c8\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"e74407a06c514b70\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"027ed5839f3998d7\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"d4f8e4ca4c578d33\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"adc46b4b32925d6a\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"fd8c6d569249a558\",\"/knowledge-medium/src/data/properties.js\":\"c8b2c578c243c61d\",\"/knowledge-medium/src/data/propertiesPage.js\":\"6a53db92118bdfa5\",\"/knowledge-medium/src/data/propertyChildren.js\":\"9482623eee84abf4\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"dfd7fa17dd1bdc6d\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"2c169853bf1c6b97\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"0287d553ee3e5b79\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"34bda7a51da1c0e8\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"06d8b565a12ca7f8\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"c25697a1e5e7d6d2\",\"/knowledge-medium/src/data/propertySeeds.js\":\"2106bbb6c332002f\",\"/knowledge-medium/src/data/recentsPage.js\":\"6e4f59c8e3afa8fb\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"ee4a48b757f06bbb\",\"/knowledge-medium/src/data/referenceBlock.js\":\"8e8bcf0b8afc9df4\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"22363436b727e74c\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"67c1effa2aa36b90\",\"/knowledge-medium/src/data/repo.js\":\"10a541b05d620979\",\"/knowledge-medium/src/data/repoProvider.js\":\"b44ded98dd665e02\",\"/knowledge-medium/src/data/rowProperty.js\":\"1f05a04070842687\",\"/knowledge-medium/src/data/searchFilter.js\":\"4e158a1e012bcfd5\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"ee5f76088ecde195\",\"/knowledge-medium/src/data/stateBlocks.js\":\"471da5d3e65166b9\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"583219ec78307a03\",\"/knowledge-medium/src/data/structuralInsert.js\":\"37990bbc4a64ae44\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"fd58a1228d5c0d04\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"3d1aca62d069ac20\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"c0f73be19f470f7d\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"37994b4efe8c64fd\",\"/knowledge-medium/src/data/targets.js\":\"1a34beedc71ca214\",\"/knowledge-medium/src/data/typeColors.js\":\"aa9e5edeeb7ba20f\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"fd3d14d79280837d\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"dc8ece2b30c3da4f\",\"/knowledge-medium/src/data/typeExtraction.js\":\"38456506c2dd3ded\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"c1838aeebe7c85a6\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"042ce24f960e9398\",\"/knowledge-medium/src/data/typeSeeds.js\":\"f97bde957a298a84\",\"/knowledge-medium/src/data/typeTagger.js\":\"5a4616292c234dd1\",\"/knowledge-medium/src/data/typedRecords.js\":\"d39fda2ccd96d621\",\"/knowledge-medium/src/data/typesPage.js\":\"4a0f6a17b9d43db0\",\"/knowledge-medium/src/data/userPrefs.js\":\"bc4f134a6bc21e28\",\"/knowledge-medium/src/data/userSchemasService.js\":\"89fbd976b95325f4\",\"/knowledge-medium/src/data/userTypesService.js\":\"294770a77b047e12\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"9730499ad9c79a62\",\"/knowledge-medium/src/data/visibleChildren.js\":\"a0d69fb5b92c3702\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"9704b021caa263ac\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"aa3dfa60e464f752\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"42c92305a0f6146e\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"9eea3e12d9c64a02\",\"/knowledge-medium/src/data/workspaces.js\":\"9f28f6d2ef850b37\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"99a425fab9d8bb8b\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"6ed4369f5d429cb0\",\"/knowledge-medium/src/editor/atTrigger.js\":\"b1626d959b817543\",\"/knowledge-medium/src/editor/autocomplete.js\":\"76ee2d3b05de84f5\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"ad72819bc8fd6d60\",\"/knowledge-medium/src/editor/contentFlush.js\":\"efd3439577adda2f\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"ced7c30d280ef565\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"68528895bdbade93\",\"/knowledge-medium/src/editor/insertImage.js\":\"0896865e538a5879\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"c6e3f8e71563a482\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"f85aceff9a4ece4c\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"77042e2aaba6d9b2\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"154f50010a83bb14\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"72827be58badb7ad\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"334cc8986594f989\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"d0949eb4484fa07f\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"14875ae7bd18ad30\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"afbbb00b6e04488e\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"fd08558f9ab5b179\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"8bffb382abf580ce\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"129278ddd9bd45e1\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"cbb8c4c814f98b86\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"15fe93795990c5e6\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"0b3ccf12a7d60ae2\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"b36e3c4b8be8fe5e\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"64cdd7968ae60c26\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"0cc10cd396d60e62\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"7720bbaafeaa9139\",\"/knowledge-medium/src/extensions/core.js\":\"e183042180e156d3\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"045ebaa5bc9ac96b\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"c194607d17607024\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"93606fd1ac5c58de\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"4a66ba741db0eec7\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"f31a9fed4a3bb917\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"4dc8c9a89729d4f8\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"a4c50c43f37bd86b\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"5125977654ed2cfb\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"6550046eb8a8b46e\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"d1c5fd580f95099f\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"93e75541d3a7ef83\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"71ca1db06af6111b\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"aa74382d98e87969\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"d9ec578c8796acb4\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"88d6c4edf228c717\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"edd4d423d0a18914\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"1cfd4fc7674894e5\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"c39cfbd8b67b197d\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"677ca9f373580458\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"e4c44532a69d0071\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"f161c1d2bac92ef4\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"5e99ba761ddcd536\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"ecb6aef28c5490f6\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"f231199e43280b14\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"a2539f8bb5e15a8c\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"188162c5cc062baf\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"20c8edd223cef6c3\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"a25dbedf0aa118b3\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"90209563cbeb8109\",\"/knowledge-medium/src/facets/facet.js\":\"bbf82b8a62b17909\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"c79b57bb8a3da707\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"1ed90bb326a08a23\",\"/knowledge-medium/src/facets/togglable.js\":\"da02d0456d6dd55d\",\"/knowledge-medium/src/facets/variantFacet.js\":\"aa889759698165e2\",\"/knowledge-medium/src/facets/verbFacet.js\":\"04eee9d4463084ef\",\"/knowledge-medium/src/hooks/block.js\":\"98b431988b6ed49b\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"f36a6bdbfbe95c2b\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"d2ba1e6ad7584ed7\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"4172ff10900bf604\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"f07257b6a877aea0\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"54f9d6c7175c30bf\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"1ed1ec52718aa65b\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"8c90bef01bbca74d\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"32d4b9852b08addb\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"ce4b89c9ea7eb39b\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"d55a580fd22c19e2\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"2ac36371bede2800\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"082e6d0e8415257c\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"9a11d0816779d858\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"0c7ba122b966567f\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"cec559c5733e5065\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"d05eecb89fedaadf\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"322ae8a676c7e929\",\"/knowledge-medium/src/lib/utils.js\":\"294b43dd63aae43e\",\"/knowledge-medium/src/main.js\":\"e01ad78eb98af416\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"b142ea1338db20a9\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"531b320cc7aaa827\",\"/knowledge-medium/src/markdown/context.js\":\"e07ba38696b929a2\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"34fad01851f99dd2\",\"/knowledge-medium/src/markdown/extensions.js\":\"037a8446ac379302\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"ba61f42e09e9d3a9\",\"/knowledge-medium/src/minimal-editor.js\":\"3c12df07f33f5080\",\"/knowledge-medium/src/paste/armedCut.js\":\"7030c45a013c6641\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"a79afdff909a5a22\",\"/knowledge-medium/src/paste/clipboard.js\":\"9f91c8fc7a84ebab\",\"/knowledge-medium/src/paste/decision.js\":\"4301097d7aae80fe\",\"/knowledge-medium/src/paste/operations.js\":\"3270c2db9bc10a95\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"3f4c8f77d854a4f5\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"1875bca75f103b39\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"980e445f4b9ef505\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"8aaab0ef8663189e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"3e3dcea1e84922bc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"4561ecf0c688dba1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"c5493c96cbaf1519\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"2b23cb25c8694a24\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"47091a7f5d8b9a45\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"5c13609b3e68ee7b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a64cd98006f86d28\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"80d764648dadd36e\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"f4b1a7e3e6895655\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"94d6bb32b48cff42\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"6c6f63747fee3b0b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"7ef3406c2cc37502\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"1f8367867a66f0bd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"48c740205754748b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"a620460d51c3e677\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"c183448656b0c929\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"f687398f12f61760\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"4d0f6083bccf2c75\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"1240d4ee8bd0a97c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"2f91fa856ee9841c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"20ae83fb2aa71868\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"7c0335c580243236\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"0c83139ab4e32713\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"abb10b784e4b95ae\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"d786a95e5f593b03\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"9905415e51d8bfd9\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"1209683b0ff20bab\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"a05bc700e382f987\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"035827f79566d104\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"4a2014c269e277c9\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"582cc1d82905bf0d\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"1571df878701c611\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"4cd614a7e9ed6ef3\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"e47140ffc080d424\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"30e07ef27fbe9b8d\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"8aa8628e167564c1\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"57d79d18dc2d7828\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"95f1242d68a26fb4\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"84274376f0c2f721\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"6238bad16112fd50\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"597b251ceedc7851\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"03dc7bf2fafe0ebe\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"517358e468909407\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"42cfa30734bb6d51\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"4417cb92f57eac62\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"19c9130042089589\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"c2c45701182ef491\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"d45e5abc72aef4df\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"10c2364a97ec15d0\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"af63900696de7151\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"82bbf53831c13a70\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"59b470bec4e3e10a\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"1d30229dde74e1b1\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"24ab769f3a9efa15\",\"/knowledge-medium/src/plugins/alias/index.js\":\"5d7fe7f32fa9d6a8\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"ac5c2b78d04cce51\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"8b9c325cccc58d87\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"52d2ca7f75894aa0\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"c78229a3a0db913b\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"661017798c2aa672\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"196e5aa70479775f\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"8cbce5b1c2d70f33\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"03bf8399d3c6feba\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"bda9c8a3975990b4\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"bb0c0941097db1c5\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"185ed0d83385eded\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"598e7660c0a10f5c\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"c20074363107ad11\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"c1a6ffa62e365ff8\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"9a97a7d7526c9917\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"fb039cfe1a90e3d3\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"825ef9eb396b9c82\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"1139dc260d57fd14\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"8c6958c9d1bf463e\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"ce1b9ff60b453bbf\",\"/knowledge-medium/src/plugins/annotations/ownThreadPicker.js\":\"da01a0bc3960cd3e\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"1563c2b6a428a1a9\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"685cbb5e60698f69\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"33e7cc992f820a09\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"58e545643ea15cb8\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"7a12f5205a0a6213\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"895b5452ca77fa97\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"5168adcf4ee9a632\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"a3c97192e4b66814\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"474af54219164ca7\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"b0476b80c4913827\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"c35bcecde28d19dc\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"14e1f7f41381cb4c\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"19e95ffbf50c114b\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"b06396fdf1251343\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"8288075e37a1d64e\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"4491b9d919ea22d9\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"34b1d563f9a170b2\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"b971cadd6f81acb7\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"45ea2555487784ac\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"34e88a0d2d35f7b0\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"69b378a9c4b1fd4e\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"2d0a89c4b8177b87\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"9ff346ff726091bb\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"b72cd9dc2e8e3fe9\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"3973542ac22aa268\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"b388453beb0df9b7\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"6492669b53887351\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"a4105ef42330d47c\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"ff4c592c8db8cdcc\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"9b763d96ef2ba8e6\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"85ebad1b8df6c809\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"1b205ff7addb3690\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"9389f4b8415583c5\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"6ad386cbfceb6deb\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"bb7666f4484c43f0\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"364daefc3f0ddd14\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"1192e78dd9a8c516\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"f0cf33e0cc43ef32\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"68d15b42521e908c\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"44c567022f13186f\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"9dbf4f3b6c8fb41b\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"e4aea841439ae749\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"6be25381516de07e\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"f05bbbd372bcdfa0\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"67df90a8321e6da9\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"a0f482dcb5d96466\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"63acc088e0baf55b\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"f622695189d8d2f8\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"29b56db2609c8067\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"c9cb523f6a9e6533\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"13d7c573b08e5047\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"716ba6bcd74bd727\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"3a0701dee6a30f74\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"ea5622750325197d\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"882da188af48a1a3\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"1e3b7e9bfdb6c729\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"89bc56f187c867d5\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"b3c8ed0f2d1ae54b\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"38d7b3bf802e15e6\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"e7bcd36730df9a5b\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"52ba6264c7fae72b\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"e5c48b2f20732eef\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"5ac8cbd39d29a946\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"529ef7a7997391e7\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"8abd183bbfad3c39\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"1e2f089764b57656\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"650482b4c371aa1b\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"f1023e0d8f904803\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"e8a4ba8721c2cbee\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"0d209745f4f273a0\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"24550a806e1e754e\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"db10466a1ab904dc\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"56ff569515e80c57\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"48a20757fdd80274\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"17280442da6a9fd6\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"71a359e6d9177221\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"f035680e2a20236d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"bc085754ba576200\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"7a00563e5514a307\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"ef7d4049608fc221\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"27c4fb7b8d49830d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"d60d622767ad411a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"88dec937a72f3db9\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"9a6bc9858fac6b99\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"0a4f21e836239442\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"7e2f862f4ff9d527\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"2c1a679ae1f78239\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"caf6d8e69af6ed44\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"60ce19b87fdb4a72\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"3cc4e0d4eb2fc411\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"24bcbd0c0cf7fecb\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"6df62081eb75f86b\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"6a9aa3f5e3257bd3\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"dcb1d8c122f8be4a\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"d6cb0bdc8679a672\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"d967316109d3fc6f\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"0d5ef308d307b6ee\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"80a67fc85cbc6707\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"57c959a755397fa9\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"fe6c73505ec432f4\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"a907f259eed77b1e\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"09aa8a8da5d5904b\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"82d4576afc3e0b36\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"48c29c46c874e4c0\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"33ebf6b2c8646903\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"c0b87933ca4fe23a\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"eff406b607379d51\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"221212aca8d147ec\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"15b2e619243691ac\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"786c5d102bd29b59\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"cd500eefc7d7e1ab\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"ca7575a4a3b0f242\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"ebdffcb9989203e3\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"02299e600761aa5c\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b37534c2ccaf70f6\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"560413433bff5d2a\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"0035d3dfe8ee08f7\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"48dc92649c356c49\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"5427ee118a7d9ce7\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"48b2d0da9fe8e654\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"78b58e00a2c10ef3\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"282613459d06ba9f\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"89a41d28a11cdf8b\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"240c8bf4a872476a\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"942c07c43b3e9982\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"31d45767b9dc7fbc\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"dc284abfe7c2f73b\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"edd32f118ad4e76d\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"24e00fbb7ba78126\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"9726ebd0c7acb579\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"9e7d227c39761cf3\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"5cbbaca1bcc87757\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"22ddefd90c65f918\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"a7bee07198253bcb\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"e787e8c3e970c3d7\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"7a9c6d40262de28c\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"0c40beac0822355d\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"6768fa02186f9afa\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"c5aa2e368c1e8b05\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"1953c75c8f23b57c\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"9a4eed9058eed62b\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"24ecb3b5b403ce7d\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"425d6f0471c708a0\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"765b2638145b54bf\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"7ec6d68043f6ae44\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"499f69c25d10fe9e\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"fb99decf3411d149\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"d1f3b5dedfda5e85\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"317d0ca9c70afe5f\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"2c6022ca42108517\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"2471157f4d118ee6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"606e6734b70e0937\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"9bf080c38b6a5f97\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"a57e7c7c40453e35\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0918fe87602dbdb8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"fee5d589edf0961c\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"6e9884990c284d56\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"660578bf8e81669a\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e365b2b880a42c5c\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"1605ba3066a34f2d\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"b6410fbd6e1f5937\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"a52aeed3540697d9\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c676ee4cdb7cf9fe\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"3603ee6a7d5c2ccc\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"5fca3d4dae3798a3\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"81802bd2a6ab07f2\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"b1e8f4c6f6d643e5\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"8d14932e7cb2ffb9\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"55efb9a61b17f420\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"98453b6654d4b374\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"a03e9fe4ea80cfc1\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"c7e6b289b1d619da\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"14b14b8517b07750\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"44fffb2d0e207819\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"61513f4e5a034dfa\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"d1ffd78f6b3d68dd\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"b6185b9934d89e1c\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"5c182320368ac7d2\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"a06b02ab743e3fbc\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"8f34d292fcbc5386\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"8bfcfdbd0d4731ae\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"51a816941ec774b9\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"a03c18e35163c18c\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"2a085ca97efc64c2\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"fdc938421f5402f5\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"3cd93182aaecf81f\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"2b0fedac0eaf9d57\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"ce9752d4776e8644\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"a2b4fa11a841285f\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"6785c29b02f969f5\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"b4d63bb63b984aea\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"904ee12b43f32e0d\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"7b695956e29a387f\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"bdefa62c41bb1b56\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"a639812ae8abb06a\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"c10188d0a847f197\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"8015db0a09b625ee\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"919734a42f57f5de\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"576855a64ddf17c6\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"c26e8f94b970f4db\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"f1be805a0625fec6\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"2c984f21eb31ae42\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"3fcbae6a5f5ec944\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"0fdce4f0b0fe2977\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"f91154d9305b0557\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"73934d2749b740e5\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"2e9c0f7314defe30\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"d64b41e5dd5fd7d7\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"809e99b4af80e48a\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"e15092c3d906ac18\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"7ba80ebe25595dfd\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"8de51bdda309b594\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"82b1f63c3e08c652\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"83c6a5e44b3e2306\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"a8e27ceb104bf420\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"a6b721e5d3e16439\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"53dd882df50fe97a\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"82a7728cfd913f65\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"8c0e3cca6c8be788\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"3b77b5ae43cf0588\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"b3a535bc7827397f\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"38ad82f3274c1302\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"fa30e5bed6a91356\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"9f5bdab47bea41c4\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"8efc9b8f3b94d973\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"ed71b4f058d649d1\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"226a9f11ea566568\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"97f5acdef5853e6d\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"da05696cd7733af8\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"31010ba22e76b883\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"899eff42dd7553b0\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"30134ce00c8c8f0e\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"adea6d3f184cb728\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"d880e2b2c2b71948\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8ddc1757b3445a93\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"ed2025afc80112ae\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"3df4382452974788\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"7b122561c3901ec8\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"b8318b450c2ec6aa\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"cd83e4704c911ae3\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"8af182c385ea0f94\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"f48c139947402fa2\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"37ac53e1d03400cb\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"b49391742d7b203a\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"a17ca04611db1e12\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"0345c3c3a7ca699b\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"17065e0fb8af0648\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"c12118772916f0ab\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"3cd955dd9832536f\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"afefda71b2999f2f\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"e118e15749cc4676\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"fdfe11c47a3052b6\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"d57b1076fce516f0\",\"/knowledge-medium/src/plugins/geo/index.js\":\"b38d76e4c4bcd843\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"5d94935f09666135\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"5e889d9ab70def54\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"d7a71b735021f9ae\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"8ef94be19a657b2e\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"a552512d90913ca6\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"3cea4daa1656ac16\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"073b00cb3e586b18\",\"/knowledge-medium/src/plugins/geo/query.js\":\"899d1b2889d47e50\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"52d2787d75440d96\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"7c4885df6f714df4\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"9aec38c4a4181c9c\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"130887f1918a560f\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"1bfb4d685e6bf580\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"14c3c7d225cb26c4\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"7f52d02fa0615e12\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"32343c33ff1584be\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"86dc2fb9f0a05ef7\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"eb299b7c1671789a\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"8d91c3a001d12f15\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"e5bb396c1cfd7ed2\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"72a7d7c6904a8dd6\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"02bda581a51b3357\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"096df0fbffe61188\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"a86cec56f1219700\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"a805c42b78466be1\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"0944bcf55ad8b929\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"1964d4c5a39ad7ce\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"994a15dacd2ba6b3\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"58e1103db5d1607e\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"edde773c3e5956cd\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"df0344d67252ac5b\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"26422f908dfd1937\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"3b2cc95b24795f49\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"c5f93db2016fad73\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"df3cc8ab7f7096cd\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"217c967137fa6273\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"f89641c20ae68dff\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"c1fee2656538c2ca\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"a74599e3f2e3b287\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"c2e51970d59dfbba\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"10159116532f838a\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4954fa84e5906c77\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"b4bfd00d2327e6fa\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"f39e46710ba9fcf4\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"d57712c958f5597a\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"2ad6c5490dc98b00\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"225a6739f0810fdc\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"b2f20d0cc392d787\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"7ab4df6208910d4b\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"ae3bcf5b372a016c\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"cf55b1619e1a8c22\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"c8c9f03c32abe6a8\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"ec02f5cda88faa6d\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"82163c5f799345de\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"3fba06dfde84af29\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"9df31091467af044\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"08a16113bf939f5e\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"553885b20a3af605\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"897de08ebbfdfe8e\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"b717adf36fdfc314\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"91762ad657e1b64d\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"f95c91a9a258d69a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"294a1ed7e3077f95\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"f0cd1b32b1d2d0d1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"7eab52e555372af8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"8c84a7f8306e1385\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"9a0c63d149718fba\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"7cc7ee4f5588415d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"0488eba3b12fa1c6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"5ab0d6bca63ec497\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"0d4f0789a20f9c66\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"13bb0be770196c7a\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"0f9a560808e5f66f\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"4c4120565e86c19f\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"dccb4a1119186ba2\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"7b7da1fcffa25b74\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"59ffb4c1893d92ff\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"385c962044d2663e\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"7409c101c24ce3df\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"54ad3d5b3c2379cf\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"08479c0cf3785dc2\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"711c51db5c1b97e1\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"fb2bf6fb0f969ed2\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"1d928ea0b6cc3753\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"4ffebace5c3e60f7\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"c402053a14a30286\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"f9534d5519ff88f6\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"fdcfec75527df159\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"4cff00e9b4838b16\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"41fc4e6bf82898bc\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"b0c8c6abae84a07d\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"c14ac50a3bfd6ead\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"bb94a594f765f6dc\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"30db6ef8d1fd51ad\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"1fd39c03d912321a\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"e0a5defdaf6890e6\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"49c4c5fa7bf42bfc\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"827dbe847d9e5197\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"5a9c53ff4efbdb59\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"bb976c8c8604c105\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"731a1cdaf77e2aa6\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"7dc2234b8d0e2422\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"f30d77d1e49553eb\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"d508dfeb9c495b57\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"3dd4849d3baabe08\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"124f77c93a544684\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"9af9089e8e68474f\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"7b66c3c0f81a3036\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"9461d93f271170d6\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"7a08317e0a217106\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"81b56b9be470257f\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"6fe706fc42d2f44e\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"676044b9dccbcd94\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"9957ec874cf6b5a9\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"ec1603847c473fee\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"d16b38bee6341a08\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"63cd80c4a260abdc\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"ef04aae5ea65e4af\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"5a4a9c5f19aba781\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"1c2f22cd6456ab4e\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"eeab189c3c9632cb\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"ed392bd130a2dae5\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"7100ad5bf63b1f99\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"4527d16abd342c6a\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"d11fcbdeb0ff221a\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"a9edd6da1b27d7fe\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"99bb1a37d91ded62\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"c4c7862e092107bd\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"85dc58a5e9017985\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"f25e28e25eed6e6b\",\"/knowledge-medium/src/plugins/recents/index.js\":\"dc26f2552997736a\",\"/knowledge-medium/src/plugins/recents/target.js\":\"c0172a848557959f\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"23b554d58ae6a5c8\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"e65c8baa6e6cca48\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"54645162e2bea0e5\",\"/knowledge-medium/src/plugins/references/index.js\":\"d417bf4be55db8cb\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"aa30bb4d2c577c96\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"0ec29c050800a5ce\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"883abd33dcd496a6\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"3b87c4cb51207832\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"9217c082905e3254\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"184822ccbb2c5a49\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"c9804164441951e2\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"7a1f9433135e2c31\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"76d54af91932ffb9\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"8e8e5cb8c78347f6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"9fd5f74bbc4acba5\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"1048ab8c2ccfd36a\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"4e3e374316ac4b55\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"7e83122db6463069\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"f1f4854cc4ce1c6b\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"bfec04c5644a6134\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"715cb5849230137f\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"3ad82f7dce0f41ba\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"88b5500ec15a05fb\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"e6149ea28f03d826\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"56fc245ec1144e8b\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"71da3eccb7c2d6f3\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"c0a38ac7303ef257\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"e2823a6cd79a4631\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"880cec03138e586f\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"93685ff595891bd5\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"b541419ab626855d\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"0bf87f3900fcab24\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"17b4dfd85e3a735c\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"c614323820dd9f77\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"63f053bb8ea205fb\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"442297416b13b8e0\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"453419225cf4ef4c\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"10d4597471c2d9a4\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"7c318a68b18e23d7\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"ece15d3b06615a56\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"a0e0474f4c352d9e\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"f255f2772eb7e6ba\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"a7c8ed1034f605c4\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"e639f584535627d1\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"333e5103322ad8e8\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"f7b1f8e67397a195\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"917e64085980d4a5\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"5d4a63b6fe49a729\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"965cdb9cd170bfeb\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"03c70660f170c910\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"109098e8aa90b96a\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"089f019940b3adaf\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"50bb975c2bf51711\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"9845b8035047a689\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"8ecb8471c0c8f99c\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"9d1807b31288736b\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"8fe209cdacab5fd3\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"d4a28ec5b329bcf4\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c6cab48f0cf5bbde\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"8faa6ad9e5317c5f\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"c8bef6ca62d29996\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"653ffe30e88c5904\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"4ee84e9dc4c91c2a\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"a373cde5ac3e3774\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"32d0bb64c03e8491\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"16af8c3a194f44d1\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"a3e634411d05035e\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"246cdc2748ef8e7b\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"c287aa555e814c5a\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"baaa336e60f4591f\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"4d569e3028a8a9ba\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"6b9987eb2d990fc0\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"64edb1504f19f1c9\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"dc4fd718810b5ca5\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"8eaf2f3a2c180432\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"9121f5bc25c7c383\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"e4e522aa7d89a7b3\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"326313a1ec4939e2\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"0de788230e12783b\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"fa193c10b842211d\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"8555756c161cdfcf\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"0a9f2956a0025588\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"a7d6149f930e5882\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"e5837e3f443e8c69\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"b394b6e6663ab928\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"8591eee5b784806f\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"9397acfba9fa8baa\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"9331c334c158af15\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"29d8944cf1f902dd\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"34d3c07dd48f68ba\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"185449c10e8a966c\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"e6f8ccad88212c0a\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"298735f3f3884c63\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"3d0348c0aff65e9b\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"2d37831ac7dd8e3e\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"ec737e1869b45168\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"2ffa8e3cc267483c\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"4d2ea09f350cc497\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"7fa7695196f71c19\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"447cc3ae168260b1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"843ce98a15d431d7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"e1f25ab59bbf9591\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"216dfbcfa8c38c97\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"5f3f85d6d6522fff\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"85608a72b2334249\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"7227eab6a1afca7a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"1b630026a4f38074\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"2d7f963cc50b1002\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"5c0ccbf94ba38896\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"fbe7008fc1844d1c\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"d2ffe4e7f61b027f\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"20571b3955cced74\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"c0e717c6b36276ef\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"f0819566224e7c3b\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"70bad43fda7667f4\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"3e07a721c5e9aa22\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"6ca9aa8cb8a430c1\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"2700556d2dc313aa\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"30e96b71b040d87e\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"77c9a35f07f2f917\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"0bdb07d3136174db\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"c2de73dabdf5a6a8\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"47243c228bf5c2ea\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"d1a70f3ad85a95fe\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"5c7602bdae00797f\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"9f308277d12ea7ea\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"4edbc8913cffa302\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"f0a48103a0bf7bce\",\"/knowledge-medium/src/plugins/tables/index.js\":\"363ff3d866c2924d\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"0a7b505c29c793ec\",\"/knowledge-medium/src/plugins/tables/model.js\":\"9c01dabdf90a52d2\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"0b1dffcab8a6af76\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"a6b8d1990cb8537b\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"13f6bacd68ccbcad\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"08ddf3081f26f2cc\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"151e8623a71caf4d\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"d0eae990cad36613\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"b04ddc157745382d\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"d086f76d0a77566b\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"18d343382458736a\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"96b09cf0fdbe3c53\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"d4a3f8cc90141113\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"39ff542e01efc275\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"9f60dc0de83601f6\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"c9136232d1226a3e\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"c6da83482deb1abc\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"966a613368d3a988\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"2ed73e0b1934ab6d\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"68629c8a29cc24d8\",\"/knowledge-medium/src/plugins/todo/index.js\":\"0ea5ffea52a8b205\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"b389ec6d3bc46c1f\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"0feab52a09dc5e67\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"56375459e2581b9c\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"90653516020c70cd\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"5c13baff3c199f9c\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"65c70e2781176799\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"f5b19511451af6b4\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"698b1d73f5d656e1\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"397d8915967cf760\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"6c24208dd7c6a7c2\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"df58228503776f6e\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"d14e9b4172a32308\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"abc2e61c44fb77a0\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"3ad99c072d36698b\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"8780d405c4675632\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"1ca6515dc51582fa\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"cde7e2816cfded5c\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"594ea5b8589c6cdf\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"38760455f9190754\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"e1ea28f740dcc26e\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"8d4759c85ed1e147\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"2f72faaf352b426a\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"64c7e2987e6310e6\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"8d4888ed767bc5bc\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"81fe9aa4b5df53d1\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"36ce0d5d09fa4eac\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"2085df46766e6966\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"cfcacc226e01ab82\",\"/knowledge-medium/src/registerServiceWorker.js\":\"b2e90ca879f19b81\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"faab97bbc2883db4\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"c0a1267ac3bb609b\",\"/knowledge-medium/src/services/authStorage.js\":\"56c5c52a3b1b6181\",\"/knowledge-medium/src/services/powersync.js\":\"f8851e0ac860250e\",\"/knowledge-medium/src/services/supabase.js\":\"eb6e9e22f796a782\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"5d508dc4b62b36b6\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"4c13d0ef3f251a38\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"0687f38bf51c92c9\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"dfc6d4f4a948ce0a\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"18b60eb35ede0bef\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"a9ab5bc7feebe252\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"514f8cb96f1d13fa\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"11f66ecb455ed7d6\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"e270f6900a932abe\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"1021b14ea384d50b\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"c45d36f4434b9e55\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"474e430e0479b2a4\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"cf3960634832b24e\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"77cf143087b420ca\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"3abdabee2803b324\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"bca38575fbd4147d\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"e9204d457d471556\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"004592aa1ba7d201\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"a7d1354aaff16781\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"64642824cf54de80\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"057087b0ac653dab\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"981ea9cf4218c97c\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"cdc628d8297733c7\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"972a6d8d9b24c0e6\",\"/knowledge-medium/src/shortcuts/types.js\":\"d86c4bafefceffed\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"d7a0e36fc0ac7ecb\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"b4328bfe25113da3\",\"/knowledge-medium/src/shortcuts/utils.js\":\"d6e40d4ec40f6d38\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"712c696988c73e0e\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"4031d51009d1bb2a\",\"/knowledge-medium/src/sync/byteTransform.js\":\"e0a3f357660ea362\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"72d4d405987c1ac7\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"325714d3de3f7553\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"24b73d5b4fbf25e9\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"70bc4e2391d31511\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"42130471689c9e0e\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"c10bc8b071f9dfc1\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"bbaac5de465f1f3b\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"078a51dfb15e6170\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"b1333e226e3d408d\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"8ec5c24e9863658d\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"c398335be01f328d\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"ebfabdf4989cb6b2\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"75b9f5eeab27ad3c\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"896a027ef4e63d33\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"09809135996981bf\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"6ed131f45c05d7a1\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"bccfdfbcf843d8b1\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"ed9bd7743c392d20\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"3d28257d1bf7d0cd\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"4540b94a1cba1d5f\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"2d3592d5f4c0aaff\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"a09ed80d4f8cdef6\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"3f5556ebdd5c72c2\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"68e6990b2156c281\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"a76883ac451562a6\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"3f156f8670ee1f71\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"dfcd4f7d9bca612f\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"2b07622fb662f6ac\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"01b8e47850b0f0ce\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"164343c5e1adfead\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"6b22e55dff97efc7\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"50d5bada2758a098\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"f2dc732d84990329\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"d76629929b28a2a6\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"f55d64cd039db024\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"df306a2fafcb1bce\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"7f5f1993c89b6fa1\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"6656e6274d0d4fb2\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"f903af79dd9f3d8d\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"a721ef84420b5a06\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"b4577bbc80c815c2\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"c2974674cb2e781a\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"6a791c7700d8e009\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"fe7dfd65ae7f6d40\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"918aaecf63a5a4ee\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"32fdeea7cef14012\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"735ef335f317ab0f\",\"/knowledge-medium/src/sync/transform.js\":\"57d7c8fbd70daa7c\",\"/knowledge-medium/src/themeBootDefaults.js\":\"45cc0e45125e211d\",\"/knowledge-medium/src/types.js\":\"19052f56a7e96585\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"4e121a8b62e0c83a\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"4ccc14682c213bf7\",\"/knowledge-medium/src/utils/array.js\":\"a0986ccaaac901a7\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"98c72bae6914137f\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"5e800729c0536e6c\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"1bce96f46990d660\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"df5fd77ddc0f6db7\",\"/knowledge-medium/src/utils/callbackSet.js\":\"49cd07fe64da89e5\",\"/knowledge-medium/src/utils/clientId.js\":\"daf5d3e9ff6c5ca8\",\"/knowledge-medium/src/utils/codemirror.js\":\"8872f1ccc5eac9b6\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"abf6aefa8d6f0ffb\",\"/knowledge-medium/src/utils/copy.js\":\"249c6f1447ef1f79\",\"/knowledge-medium/src/utils/dailyPage.js\":\"97eaad9cf369eaf6\",\"/knowledge-medium/src/utils/dbForensics.js\":\"b117d8eb4d493fb8\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"142963e934cc55a2\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"ed18ec78fc5f0238\",\"/knowledge-medium/src/utils/dialogs.js\":\"35912e67ab4f6a21\",\"/knowledge-medium/src/utils/dom.js\":\"aad50a1b7b463636\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"a4d84eec43f95b49\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"44beb2e3ae83ea39\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"ed9c00a1106ddaee\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"354526fd2568552e\",\"/knowledge-medium/src/utils/flipSlide.js\":\"114a1ce6a8da2b55\",\"/knowledge-medium/src/utils/fnv1a.js\":\"4434adda0ee6269f\",\"/knowledge-medium/src/utils/formatBytes.js\":\"17c1eab572171620\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"b2442a7cdcad2eb1\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"e93777d0e5a8e7c3\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"0290b4723c9f8685\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"0324912b7c002d31\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"c605c3db3dcfba5f\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"1b7ee38760b27725\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"bef33d634edf01ee\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"6e5749ee15315412\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"866310b38b393bd2\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"34ed63eb6696229a\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"bf5ecde912037491\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"62a177493bbc4321\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"eb63d9ba8cb965bb\",\"/knowledge-medium/src/utils/markdownParser.js\":\"ad7c2b769a94f520\",\"/knowledge-medium/src/utils/memoize.js\":\"698bb8c3ae9fd3f0\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"8eac30a0de057f2b\",\"/knowledge-medium/src/utils/nameList.js\":\"6cb9551484559ada\",\"/knowledge-medium/src/utils/navigation.js\":\"d7ce251b9ac45a4c\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"6ac7011280b952fd\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"5ac766b77e2c7981\",\"/knowledge-medium/src/utils/panelClearance.js\":\"207b61ff911114a2\",\"/knowledge-medium/src/utils/panelHistory.js\":\"622c50588601f199\",\"/knowledge-medium/src/utils/panelLanes.js\":\"854f1d8290f996a3\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"e84e6bbbf95f49ab\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"61a6c996db67e87b\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"e4083e2443f856c1\",\"/knowledge-medium/src/utils/platform.js\":\"f2b8cd80c855690c\",\"/knowledge-medium/src/utils/pluralize.js\":\"3a34411acb228580\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"ccd2582969a53f0a\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"9a9940a186050762\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"e0d6ee323798ff2a\",\"/knowledge-medium/src/utils/react.js\":\"007df059a4c87092\",\"/knowledge-medium/src/utils/relativeDate.js\":\"c51d0532ebd4b567\",\"/knowledge-medium/src/utils/relativeTime.js\":\"d8e4d002ec7d0283\",\"/knowledge-medium/src/utils/renderScope.js\":\"377f5e70f3d8684f\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"851897bd70010b7f\",\"/knowledge-medium/src/utils/routing.js\":\"62bf2b7bc3574722\",\"/knowledge-medium/src/utils/safeMode.js\":\"a174c2f5b60f0edd\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"34ca8d156ed12d05\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"4f3a9ec7ea725e41\",\"/knowledge-medium/src/utils/selection.js\":\"46ac4dae1e144870\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"c2df8808cef445f5\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"a61a5584002f9bb5\",\"/knowledge-medium/src/utils/state.js\":\"96aae131fa780bd0\",\"/knowledge-medium/src/utils/string.js\":\"f4c523981ca50d93\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"757d4fff133b26c7\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"783a1892c3142d89\",\"/knowledge-medium/src/utils/toast.js\":\"c611685b18c861f4\",\"/knowledge-medium/src/utils/toggleStore.js\":\"a8bbf9bbd3dfd2e5\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"c4b7fd0d448cdf8a\",\"/knowledge-medium/src/utils/userActivity.js\":\"5c651dfbd904151e\",\"/knowledge-medium/src/utils/viewTransition.js\":\"5b6b6a9ed048c7e9\",\"/knowledge-medium/src/utils/viewport.js\":\"e6a254cf992bc22c\",\"/knowledge-medium/src/utils/webLock.js\":\"6936c4ce68833ae3\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"363d6314f8565b5e\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"7e6a15e0bd24920f\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"6191fa982b63c31e\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"e1b6222eaee1d7e8\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"a6ac9f3811fdbc46\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"ddc2d54c2cccc3f4\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"b2152b7181a29bd5\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"d71b7d0b9854d911\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"d0fd5d4e30d8167c\",\"/knowledge-medium/src/vendor/react-dom.js\":\"b8589c4fb806dd37\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"b711b49da385a6d4\",\"/knowledge-medium/src/vendor/react.js\":\"f55ff3c7442632f4\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

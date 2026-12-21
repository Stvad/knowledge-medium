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
		buildId: "430acb51a541-0df5d1b0",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"83e1de8e6216ec3b\",\"/knowledge-medium/index.html\":\"83e1de8e6216ec3b\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-Baxv1gBY.js\":\"308076dee1c993a3\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"2e113f81f5e99639\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CEPfQtQH.js\":\"cbc1068f20491593\",\"/knowledge-medium/chunks/FacadeVFS-C6UJIXer.js\":\"07359f2de80dc3fb\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CCIZAktc.js\":\"45f32ad4af7df3c1\",\"/knowledge-medium/chunks/MemoryVFS-BiD-9KUw.js\":\"b64f4714d1de2ae3\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-B-jX8Rxq.js\":\"24e696f33a58b7fd\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CgYYolnU.js\":\"841b7c37b3c961b9\",\"/knowledge-medium/chunks/Preview-C6DUKksL.js\":\"2f438552fedd6d25\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-YNlT1JxH.js\":\"930c70dbbf5785d3\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BVc7hGmn.js\":\"7f6384ddfeb09f74\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BG7vuLKh.js\":\"76f80a532d0d9a9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-DqyQSBD_.js\":\"29e346ddd11a3636\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-AXvY_nga.js\":\"ad047fd73fda8f14\",\"/knowledge-medium/chunks/react-B6hRoBSL.js\":\"5e95803ec784cd4e\",\"/knowledge-medium/chunks/react-C3RcQPjh.js\":\"7b1f16bf2e322d9f\",\"/knowledge-medium/chunks/react-ChXxbQsJ.js\":\"a7ee71199d906779\",\"/knowledge-medium/chunks/react-DJeYm6MJ.js\":\"12e0b24a8027018b\",\"/knowledge-medium/chunks/react-DP1Ru3Wo.js\":\"06a8a020eaf589de\",\"/knowledge-medium/chunks/react-DmLtYwdK.js\":\"86d31e4978f82d26\",\"/knowledge-medium/chunks/react-c6jYdCFn.js\":\"0f813d65e6da48ef\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CLToP7ca.js\":\"be799c8aad721bf6\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BAvXe9xZ.js\":\"af87ddc8d565bb73\",\"/knowledge-medium/chunks/react-dom-server.edge.production-D1pZQEQb.js\":\"3e677b41ec3471b6\",\"/knowledge-medium/chunks/server.browser-CGjjDeZR.js\":\"be59b7c3f9b10411\",\"/knowledge-medium/chunks/textarea-CFAELM_D.js\":\"f8993db99b35d4d0\",\"/knowledge-medium/chunks/ui-CvM0NdcO.js\":\"f52732a36f080662\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"875174fd8723189d\",\"/knowledge-medium/src/appUpdate.js\":\"e33d22cfbab7de23\",\"/knowledge-medium/src/appVersion.js\":\"ba8737c7e902864e\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"afa7052fe6e6bc28\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"452feae4c850a51c\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"bb5ff2035be5b837\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"4878fcd6d4ce410d\",\"/knowledge-medium/src/components/BlockComponent.js\":\"cb9065e4d9975a46\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"7c3579ba01436e04\",\"/knowledge-medium/src/components/BlockEditor.js\":\"93ed03a78e32d4a3\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"02b747de23fa6eff\",\"/knowledge-medium/src/components/BlockProperties.js\":\"f2c57795f6368c98\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"41b0395dde6f1c6e\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"6b5adf095c675b79\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"9df766653299d51f\",\"/knowledge-medium/src/components/DividerHandle.js\":\"be9dbf1c4ed3e2a2\",\"/knowledge-medium/src/components/DraftEditor.js\":\"d9069f8777d1088e\",\"/knowledge-medium/src/components/GutterPill.js\":\"f60af906afffe07c\",\"/knowledge-medium/src/components/Header.js\":\"d10b66a932dbdd0c\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"06c9ce9282371661\",\"/knowledge-medium/src/components/Login.js\":\"6acc9d45cfe2ae88\",\"/knowledge-medium/src/components/SourceReview.js\":\"91c7bd871f9410fe\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"1db5dc62f9a4c642\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"6841ca3293432b8b\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"5b8b577f86afb18b\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"bae4d542a38ab0dc\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"0409be49cab4a181\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"e11e41572afe80c8\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"3100b7e44bfd59c7\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"4a04232da816c37e\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"775a8d77af9ffab3\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"46241ee24933f02b\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"044fcf984b063c13\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"9e816224d445cebc\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"c9661039bb93bd82\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"0a27f69fe59ea4ac\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"cbd4de1024184780\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"eec570a255304eec\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"c046b428146a86df\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"a2127eb8a5891679\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"14c93fcd44d634d1\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"8ae7dd8baf12e0d9\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"356fc3800e5d62d9\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"2e6ab7e1b7337767\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"2b3f0b9686800227\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"daa07ab32b047f36\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"02fede269cf7a8e4\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"447c9a004b2826b4\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"17b64efbf6ce243e\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"d4b771252a1b4e56\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"9179ce557baf280f\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"e242df15185da87e\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"ccd0b06fa3c58367\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"2fc01420234f610a\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"498335f849a01491\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"133883d1b03bdf77\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"ad33867f8951ed20\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"e8d1714eb2e1694e\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"1dbd1682408b4e4a\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"83d99514c7a9bc05\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"049d6f20737a5a39\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"d8ffbd5cd3f7f7d2\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"29d8c4627b403eb4\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"66c97ac1586ed1fa\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"51d15c1ed182b685\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"d69e58bf35a25309\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"453c49d5270fbf28\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"13cbed43997dedfa\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"29784a3928c4b60e\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"994491d0dab63146\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"9798f346365be818\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"5890dfb1b6e7d0b6\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ef182bb67f389ce8\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"0ac6262c7d5b5d09\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"d2449430f8aef53e\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"411f76c824c7ce90\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"9a1261dd711113e7\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"f500941665da1fc3\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"937251fedfcf0262\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"abdd9d49867e95d5\",\"/knowledge-medium/src/components/ui/button.js\":\"2e3e2a8f88e3771e\",\"/knowledge-medium/src/components/ui/card.js\":\"36b72e654346d837\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"fb906baca0db8a7f\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"f22f547d63bbe081\",\"/knowledge-medium/src/components/ui/command.js\":\"7d10e09adb7ac872\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"76457ba2525f7a28\",\"/knowledge-medium/src/components/ui/dialog.js\":\"9093e9178acae8ce\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"7fc1301218ca6e0a\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"6017f7901c1c1be8\",\"/knowledge-medium/src/components/ui/index.js\":\"5da5eac45c79cd1f\",\"/knowledge-medium/src/components/ui/input.js\":\"df1b8d795363e791\",\"/knowledge-medium/src/components/ui/kbd.js\":\"996876f4fad77a49\",\"/knowledge-medium/src/components/ui/label.js\":\"f455e07c12323499\",\"/knowledge-medium/src/components/ui/textarea.js\":\"513a785423ecf4b9\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"009888feae892c37\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"9e8e08626121d402\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"0dad95a06a804f1d\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"56beb1b945835908\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"bc31945427347c6d\",\"/knowledge-medium/src/components/util/error.js\":\"41f2ba2607c3a3d3\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"e35165b2a44fde23\",\"/knowledge-medium/src/components/util/suspense.js\":\"6c302be496cb319a\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"ec94ccd4cebfbb0c\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"b2bc7c32d97b8ac2\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"60d0c3239c601eb9\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"ba639f0f0e6e78e0\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"9987ddc9448fd0fc\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"6283cde390168711\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"5a7d51c9968783c2\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"256b1c6de832211a\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"2744b208656046ca\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"666710e4a01da5e1\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"eef8adea1d9c7b2b\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"386eee9226cbc68c\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"2ba4be50e9b3d737\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"aa466e73b2f7db98\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"95ce170487822a40\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"980a150a3781cfd0\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"0d668fff0523981c\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"53c71faf6527fa2d\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"fa06e64701868ee6\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"eeddbc0ee0c363ee\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"5d7f124baaae2871\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"dbdf1cd975249e3b\",\"/knowledge-medium/src/context/block.js\":\"2560ddcc8cc1be2a\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"9e9429553f5b6954\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"ca7cc28ba053c190\",\"/knowledge-medium/src/context/repo.js\":\"eddbd340d574c0d0\",\"/knowledge-medium/src/data/aliasClaim.js\":\"a52ca5f61f6fd187\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"550f57f9893e61a0\",\"/knowledge-medium/src/data/api/blockData.js\":\"0f0c58b60193bcc6\",\"/knowledge-medium/src/data/api/blockType.js\":\"2987ba8209f79055\",\"/knowledge-medium/src/data/api/changeScope.js\":\"9b54271e87ceebc3\",\"/knowledge-medium/src/data/api/codecs.js\":\"292f45eaf14ea99e\",\"/knowledge-medium/src/data/api/derivedData.js\":\"5a48fc1ec63cb4fb\",\"/knowledge-medium/src/data/api/errors.js\":\"3131d776698c4c57\",\"/knowledge-medium/src/data/api/events.js\":\"c4314779bf3df92b\",\"/knowledge-medium/src/data/api/handle.js\":\"db12a45fbac6b2ed\",\"/knowledge-medium/src/data/api/index.js\":\"db82b8d15c26d0e1\",\"/knowledge-medium/src/data/api/mutator.js\":\"57393dc3b7ab9ab4\",\"/knowledge-medium/src/data/api/processor.js\":\"a7f99d2f10645201\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"1aa9342f0c7d8d7d\",\"/knowledge-medium/src/data/api/query.js\":\"bbc4a72a69b6eb48\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"5db38493deefa129\",\"/knowledge-medium/src/data/api/schema.js\":\"db12a45fbac6b2ed\",\"/knowledge-medium/src/data/api/tx.js\":\"db12a45fbac6b2ed\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"b2c3cd73bf3e318f\",\"/knowledge-medium/src/data/api/user.js\":\"6eed0df2757ff9f8\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"3ed722c59660ac89\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"2381ab5fdcc247f5\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"a3e55cc282cf96b4\",\"/knowledge-medium/src/data/block.js\":\"db2b1ae3769d105c\",\"/knowledge-medium/src/data/blockCache.js\":\"03713453d3ffd8bf\",\"/knowledge-medium/src/data/blockId.js\":\"9496e4f83905bc64\",\"/knowledge-medium/src/data/blockLiveness.js\":\"62392336e82fb63c\",\"/knowledge-medium/src/data/blockMerge.js\":\"d2a1eb434293ce02\",\"/knowledge-medium/src/data/blockSchema.js\":\"09f87071119302dc\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"2685264ba5821ca2\",\"/knowledge-medium/src/data/blockTypes.js\":\"90a93986ec498e61\",\"/knowledge-medium/src/data/childrenView.js\":\"96d2ecd0b000b8a7\",\"/knowledge-medium/src/data/clientContext.js\":\"e75146c0c15f53d8\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"d16cd93b3edc5158\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"1aaeaddba1ea3a0f\",\"/knowledge-medium/src/data/derivedIds.js\":\"e230922dfae087db\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"2c4de865950af751\",\"/knowledge-medium/src/data/facetBridge.js\":\"2baf626ca1b4b3f9\",\"/knowledge-medium/src/data/facets.js\":\"adfa3773fac8e408\",\"/knowledge-medium/src/data/globalState.js\":\"2d83d63412c99133\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"cc6cb9494186f845\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"323b340456909445\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"7a454008710b933e\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"0d2bbf776c5d6486\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"c8c59619f874dc90\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"f51a10c632ce09c0\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"9df654c6df88f745\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"e35c98445ab10028\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"5aae8e01780b8d4d\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"d18306d2442dd00e\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"a8ed1105f67debdf\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"ce834d1c09502ac8\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"03bb95b0d96699c0\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"af62dbcad0ff9fb4\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"319d68ea6c026b3c\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"73422b249d62c2f2\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"7bda2600aeb9d91d\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"20f50aceafd9ff4c\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"7c59428aa507e5e5\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"6a5b8db01f4ca1c1\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"820f09dc35d12691\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"26853bd8ebd3e5d8\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"4d6bdd353030ee27\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"e2971034f1c32217\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"0ef6e83e4cf9a6a5\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"d260e89e5d3b2862\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"d2fcd9e0d13f0be5\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"75c08c7beb29c018\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"22cd01f1f419a249\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"c3dac69dde6caf08\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"b764b00cb319fdcb\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"47a2af0de352628b\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"6e2114fe8eb7cc57\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"394e11a9824ccce5\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"0f011066cd20bdf6\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"1c7de4b37028e273\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"c0826a907366aa50\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"4c1f4cdffebacec2\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"87f427453fd1b018\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"2ebb617fa74ebf67\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"d745be088bc9b5d5\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"d5eee75f4289e61c\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"a0f325f2dc2f4ad5\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"4b09fac07f6cc33a\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"a14b675bd3b7d9de\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"1a9a61fba1c6a497\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"2e27e46fc687e5c0\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"e3673ca89c5b974d\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"29d2a720ba8c6b40\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"520be81482c888c1\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"9684853391cbed13\",\"/knowledge-medium/src/data/invalidation.js\":\"e660ecd0a1a77d2c\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"77e82871f992e1db\",\"/knowledge-medium/src/data/kernelPage.js\":\"cbd641d6a81affe0\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"3f2a14c2e82b73e5\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"f82c58f202ea2170\",\"/knowledge-medium/src/data/localDbStorage.js\":\"a37e23a11b55aea9\",\"/knowledge-medium/src/data/localDbVfs.js\":\"0cebff8bc3fd8ec4\",\"/knowledge-medium/src/data/localSchema.js\":\"a7212757584905bf\",\"/knowledge-medium/src/data/maintenance.js\":\"8429f7e3e00fd65f\",\"/knowledge-medium/src/data/mergeProperties.js\":\"9118ace0e4c5f816\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"2c3a1ada35e51423\",\"/knowledge-medium/src/data/migrationsPage.js\":\"b414d5ad92e7a4f4\",\"/knowledge-medium/src/data/mutators.js\":\"34283547b7629d8e\",\"/knowledge-medium/src/data/orderKey.js\":\"14f726be077722f2\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"7f11a8fb02ea245d\",\"/knowledge-medium/src/data/outlineSurface.js\":\"a644a61ca5a6d8c9\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"886923a3955d6ae5\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"0ae058d6cabf61d8\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"089bfee9b2481aa1\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"233ce34b518ac038\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"7804e67e61e463de\",\"/knowledge-medium/src/data/properties.js\":\"2c6e131298e29b42\",\"/knowledge-medium/src/data/propertiesPage.js\":\"884d9c4e3fc79131\",\"/knowledge-medium/src/data/propertyChildren.js\":\"2940d133776ee339\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"0ca88a0a054e17ce\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"48aed65bb0ddadc4\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"52fb1b2618c18635\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"89a5274ee84229e9\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"13d1622b35f97ada\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"d2dcb9eea92f1d7d\",\"/knowledge-medium/src/data/propertySeeds.js\":\"5b436052b3fd5c7f\",\"/knowledge-medium/src/data/recentsPage.js\":\"ae2bd2d89364ff62\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"e85cab2f1b20e411\",\"/knowledge-medium/src/data/referenceBlock.js\":\"df14c7a58f3c33f7\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"90a58dafa52d736c\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"a721b7f48af7b276\",\"/knowledge-medium/src/data/repo.js\":\"6e9fcd75dd397679\",\"/knowledge-medium/src/data/repoProvider.js\":\"bb09d9fe58dfd6aa\",\"/knowledge-medium/src/data/rowProperty.js\":\"190dccd700956e2d\",\"/knowledge-medium/src/data/searchFilter.js\":\"47c80edf81c27f30\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"8c052bad579607d4\",\"/knowledge-medium/src/data/stateBlocks.js\":\"c60369438a794141\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"6aede2cbc4c83176\",\"/knowledge-medium/src/data/structuralInsert.js\":\"c69b042a5df1b01c\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"48f6db693ec08615\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"8f54b34a20062a37\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"a4a3842b9a988c0a\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"626f006ebc6a892d\",\"/knowledge-medium/src/data/targets.js\":\"c40b1e0bf5f91cbe\",\"/knowledge-medium/src/data/typeColors.js\":\"9c233b0107e0f42c\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"ca7a5dcf0eda5598\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"d0206b62d4b54a64\",\"/knowledge-medium/src/data/typeExtraction.js\":\"0670221aca1919fc\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"2d13f69df4aa29a5\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"ca0ef21af610e182\",\"/knowledge-medium/src/data/typeSeeds.js\":\"fb32521e71f56588\",\"/knowledge-medium/src/data/typeTagger.js\":\"9c15c4fa0ff73153\",\"/knowledge-medium/src/data/typedRecords.js\":\"8d44ef49a7080601\",\"/knowledge-medium/src/data/typesPage.js\":\"4e80fd7fe2a81970\",\"/knowledge-medium/src/data/userPrefs.js\":\"80cbd42e90dfd667\",\"/knowledge-medium/src/data/userSchemasService.js\":\"7bd41fc1a06d492f\",\"/knowledge-medium/src/data/userTypesService.js\":\"2d14adcbf534dbc7\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"a5e7c81869e4e686\",\"/knowledge-medium/src/data/visibleChildren.js\":\"ded7148da101404e\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"1f0946d8ada9272f\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"15dd19f3719d3ce5\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"9eacd5e6fe913c77\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"cad57ef6514b885c\",\"/knowledge-medium/src/data/workspaces.js\":\"d59637b5535414da\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"1b093673be37994c\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"ac0c5894177b21ce\",\"/knowledge-medium/src/editor/atTrigger.js\":\"99bb6f36b062e486\",\"/knowledge-medium/src/editor/autocomplete.js\":\"c2bc5801d712c6f6\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"93696d323fb2b2d7\",\"/knowledge-medium/src/editor/contentFlush.js\":\"f9a4d3a7c29e122d\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"2d5843a1aee9309a\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"51fd639078d12381\",\"/knowledge-medium/src/editor/insertImage.js\":\"d0c4dbf01a030334\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"ebc0497c47c6697d\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"db75e5dbe7f47a9f\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"e5306452b1e22ce6\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"c62c4c6f4b6cbacb\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"aa1477e6ec5387a5\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"857a853d7afe26d5\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"ff8150db2308c872\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"ace8c195c6bf56fa\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"51eab1daa2d1832e\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"754537af4d621975\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"4ecb77dc14a90604\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"2bc8b2f2e2efeed5\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"4e2dc4852cc28a8f\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"38ff8fa7e8ce86dc\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"ac3232ed45583918\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"f713e8e73479b070\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"edda974697fbd873\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"92b8b39d36b11da5\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"47b7149a491292fc\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"ed25800bc5f1f49a\",\"/knowledge-medium/src/extensions/core.js\":\"bd5a7b3297a01de8\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"697c40e92c966d7c\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"4be6fd4cd2e9bc1a\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"f10859867cb852c3\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"f3b03ad4b03f9ebd\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"d261875876b234f9\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"fedadafbb9dfe8b0\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"8a4daf3518e0ee7f\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"244057d38ade1bee\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"907d56dfa78798a0\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"a5a86399a103935f\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"dae1b34b697cb7f1\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"827c17c5f3c91cf5\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"3baf5198ad027d3b\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"5dd55f8f34fa51dc\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"2adbf44ae7f995c8\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"85f43d2c177019a2\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"a05002583203bf56\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"ce7167bc784bf7e0\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"baa2d33b6819215f\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"0dd955e96ca06bc4\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"905514571d6e0435\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"face849594e6ab28\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"c86674c6e63a8e72\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"a6274f0d8b822739\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"4231362996749c11\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"12052089aafebc9b\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"ef1d01c4d838ac09\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"b13e33aa065b683b\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"1c736fcf2a0173a5\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"caf1fb2e0e7dbfa4\",\"/knowledge-medium/src/facets/facet.js\":\"02bfde5140247caf\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"97b1ffe2d20b1cbb\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"bcb7e746316b7082\",\"/knowledge-medium/src/facets/togglable.js\":\"85d3eaec692502b8\",\"/knowledge-medium/src/facets/variantFacet.js\":\"365bbcbd9b30afb9\",\"/knowledge-medium/src/facets/verbFacet.js\":\"3b6b53e7a1bb1617\",\"/knowledge-medium/src/hooks/block.js\":\"76d225fa35e6325f\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"6c0b9e0a4305d913\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"8317aae4db914e95\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"567666d36aa88893\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"1cdcd9c17500290c\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"0062949462a18a79\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"fb311fd2eb1b0b64\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"d3ebc650f9ed3ee0\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"adc3691f4f18e3dc\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"9443ab568d2a2b72\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"418186cb62832949\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"95ad70159b42cd60\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"4229172b01b0277f\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"dc581e036014eb84\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"06e0148132beae60\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"115e6738b8a84318\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"b01cbab01e3becf1\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"1179e96cd4988fde\",\"/knowledge-medium/src/lib/utils.js\":\"728ee8f99e73e118\",\"/knowledge-medium/src/main.js\":\"4971b97a32e7eea9\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"c200a1a57963adaa\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"cc29fb0383ad10b6\",\"/knowledge-medium/src/markdown/context.js\":\"e800a0c7628ffa3f\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"ce5c9285cf431f13\",\"/knowledge-medium/src/markdown/extensions.js\":\"e93a36f7d1877c10\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"c78ab8ad12e707c7\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"c8bf200c41bf6c9a\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"b1c0261fe6dca992\",\"/knowledge-medium/src/minimal-editor.js\":\"f823113ef82a583a\",\"/knowledge-medium/src/paste/armedCut.js\":\"fcc468165e9f9cfa\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"0fcbc592bf73f715\",\"/knowledge-medium/src/paste/clipboard.js\":\"2aef60a8d47cbb0b\",\"/knowledge-medium/src/paste/decision.js\":\"545c0b8829d9992f\",\"/knowledge-medium/src/paste/operations.js\":\"455f4ecea5cedcb7\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"5fce3d3ce439cc71\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"f883a5ba086aa247\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"2b99b82d4ec41b84\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"a816220824c22313\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"39713bb970c16676\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"59b27a34cc2e58dd\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"9ba3da27793f2929\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"f1d111ebcb1592d2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"e0e052a66635056d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"5d3458e74cda1843\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"4af9927fa5261997\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"2118930c732345fe\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"f49a2a0bcaa4ac73\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"cfe1ac7664da9c2f\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"bcd40f5ebd6e11d1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"abf438611ae9d56b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"a6f79bbbf7708032\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"c71f66da15a6355c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"5e6b3fabbdaad544\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"0fbd32882894154a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"65e7eea2f5b7eff0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"d7b0ddcb1761424a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"cdc36193cf33b6be\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"bc336b8a497001fa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"6a79dcacaa1b70bc\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"826ce8a4c0b5dcee\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d1222fc69931db98\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"89a9190d6047a2de\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"8610aaabdb2a4894\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"b6a52d4402949a33\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"7177e796a1fe7a2b\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"ee554a850ded8196\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"3f30c0b7429bac86\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"5bfe00d640809511\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"f35129798485f707\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"4caf53b5c8eb5aba\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"b6c535da5b85701a\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"a9d9a33d55589bea\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"aaecbf9ec97c3b88\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"5e59502f8cbb0db9\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"57ee1abfaa50eae3\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"0f0aa35c2d7ec28c\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"9749b01df9ae23a0\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"e44b301e16ea47ac\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"1fe0c55b0e6e17c2\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"9eebf1f495a89f67\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"40fb64e49a242099\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"673e367530ae853a\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"bb272179808a0f2f\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"035d940af64a8770\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"e2393b0de9d931e9\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"cc8012c15401ca78\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"7b6d8037adab3a26\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"7f3fa1e47517df01\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"1239fc0e4855d95b\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"4e1e47eb959fb9b5\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"9a800c6e73d4a553\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"13e2bd6d77a10071\",\"/knowledge-medium/src/plugins/alias/index.js\":\"7a3ce17aa7e85dfd\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"7509d839739d1f5a\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"e3a27024c7313435\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"e5fe33adcfe00893\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"ddb598d7b2deef86\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"846e94993dae2fd3\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"a93d0e92f1933049\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"40cac1652c4e4304\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"38787e3d680eb4d3\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"b9f3ac363b292a51\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"762b9f396d38540b\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"a42e7676fb250187\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"f74eef9c5639634b\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"a7cebca5ca6b284d\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"518b3b47b0a1f7a0\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"0fe3a8ace77b54bf\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"ffca4832a274a44d\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"4a4540eed6e2af33\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"89534a5c2cf9a5dd\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"07d653bdcbc24ca4\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"328e64003af001d8\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"90fc9c63ee97bf0e\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"7751aa738f1ecd16\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"cd3e83ca8c239ddd\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"b83aa86f3629b8ea\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"af447bf5666b02c8\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"8ec8c8c564862c4d\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"0f9475487092c8fd\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"d5254c75169ae637\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"e1181f36b190ffdb\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"5be9873a5af17f78\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"cde2ff11b73eaaa4\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"9d26ec36fc9e3179\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"c85642c5269b3fc6\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"6bb3d4eb0368c6d9\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"92f9ae2d18a05b05\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"2b785fe45e100432\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"f46907bf9b132bf2\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"f19eb2236b7499a0\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"156d20161887a24b\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"4e3e15d5f4288cef\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"6a1fca181472e03c\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"ea11a4de51327c09\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"13f8ca7a4bdba0d5\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"1d7458498a48743a\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"97482a5015c26468\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"b06b3e905273b447\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"e1c030b45547be1b\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"c7b1d9e8c0ab4694\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"103294aff9919d93\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"905f5349dc642228\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"99ec11fefe633dd5\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"ff7b2ef876859dc7\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"933ebf235aa35e51\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"c9e584169da05798\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"7e858153a1fd8c3b\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"76cbf3daaa2363fb\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"8bca4a73a17a1050\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"4588f78fcb570fca\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"4752ea1453714813\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"88827dba8fcd8927\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"3742b6058b31496f\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"c30d14b1410cdb95\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"1d09eb5a8376e31d\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"a7ab096d8f7ec2f5\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"6d0f286e0fcc21e3\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"452c5a20527dc631\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"c66726dc4cf913a2\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"7e0d9a3e318fb3c0\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"4db78651c141fa98\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"937bf49de38a2898\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"d25b91618b48a218\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"e7d6d355e364b103\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"107b35e376f2469b\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"5ae901490ade5726\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"daa86aae4e9e05ff\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"de79c40070f26b4e\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"9eb1835e2a1385d7\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"2b0e2ed26a2f38ad\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"6990c00930bcba53\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"1894a6f0a708927f\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"14c30288c599daa7\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"b5d95facdb6f0340\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"267cdae864205c04\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"7dc5871a58874509\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"4b8cea6fb7b84f64\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"40f9a601eeb78270\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"46de7ceaca627a8a\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"e3977a4e93109f68\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"4ab3cc7747444b14\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"8a54fbe13f2c1c4d\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"ac41d7fe72b12d8f\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"c746f49808db2756\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"b252b654fa9d5242\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"9c9d1ec61bf2446a\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"4a1f4eed9963dc0a\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"c6b084b846774670\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"22074f5d2f3d255a\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"492dcb93ec37ea94\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"eac04664c8ac7865\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"82cd585878730a88\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"2d6bc00541fcec17\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"a8b51ffb029b0cd5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"5d5753d409cf4bc3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"26ae35a4f2a729ae\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"9349f8a9f2bd59e7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"b92b20dc41fd23f7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"2c12aaac1c7682f0\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"dd5dc9a9c6ed3cbc\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"b72a7e6c99498259\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"647e852ef7b6c8e9\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"b9a79b40dad410f1\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"52526ab736b8d2a3\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"e5e93758071415ed\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"9904d4861afb340e\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"8c37a218bb9e9a2d\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"41c25e48b68363c3\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"779fae96442daac0\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"d7d6dccb1b25dd30\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"57de586a5803977f\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"95b128bfa8dc8f90\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"4628f22e8999013d\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"d34dd20fa545a944\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"ad666677f0b7fe1b\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"e0f83744d3713f1b\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"6dfb5b6c71dbfc0e\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"b2ce4d4a1f6e5eb2\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"8eb60bf476bb54e0\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"b0748362cdecc1ba\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"3010c8b1239f8019\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"35fc7039990e291b\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"72bc84eedefea252\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"aeb893199de4abaf\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"201effc47e75c9d5\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"7f7978a72f76ae56\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"56eb87e80088fedc\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"0a698742de0ad66f\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"5dc1c25cdc0842b3\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e9c03d5a8c49ffd3\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"1d1156c52277a637\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ced39070fbe0cefb\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"03424d7b5d49e87e\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"c9ae66ee660427f3\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"4d4f3a6157dbbce4\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"3d5121fc3ab969bd\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"c5a297f7f5b778fc\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"2661741bea7ca10a\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"1b23bbd1ce4736a5\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"5a42454ce07b886a\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"4d2e627681cb4e48\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"f068232c29074757\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"61f8aae1066d390d\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"9ff49adb832c2789\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"eda4b2bcb85d43a4\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"7ae8e9300fbd4943\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"f7cb9d5a5564d977\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"2de9dee9166b3405\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"1a3dd9ee5f2e1b0c\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"398754ab90c2c4f7\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"cedb7cb4937ee61a\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"2b1e81e8ab24b523\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"bda05b38a0994ad5\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"e19e594b273aacb2\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"0e8c6270aa99bf44\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"94e470d413a9e609\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"f67dee5b79414f9b\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"2a2ad27f6f407f87\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"22c28405a48754a7\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"d8e377bcd5275f4c\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"cef94eb3e92503a0\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"153cc44fdca8bec2\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"629534885281a64c\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"c0959b932f421219\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"0c97b26167a21b3b\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"990314c2c21bb82f\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"867f88aae0e0cc39\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"5e110b8db7fe52ed\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"68bf44d3920316ff\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"7aef789ddf92a4b2\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"d1eef9b63c362264\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"034f654858f3ed37\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"3ebf2b4747fa1046\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"837851e1f863c6f9\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"83dd320c92032eaf\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"b2bb4ef017d30b08\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"557366bc32a4ce7d\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"6906c2acbb279d49\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"5b90c3b735d8114a\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"92a1c62db22513bd\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"d11eb58f1dcfae10\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"7129a45b77e8b6fe\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"deb931219fe65e98\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"721a9cb74fa84698\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"576af89a702cd846\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"f34bccac0d3f0cf9\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"52535d2e97dba834\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"e219bfbaa9a4b368\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"5c3125a639af7a34\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"a6850b39abb7dea2\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"138aac823aff756f\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"906493a3eedf094b\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"b45dd79ae50ff93a\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"63a446d539fb19d3\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"a6d7783bec7c4105\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"d887825e225ff93b\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"f3643e57470a6b68\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"7f692cdaf5e6c7dd\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"8988c8a0d69c1e18\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"abbdc9515ac570e7\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"a48d41f2cf8b080b\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"9fe3a107d046ba14\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"6dd76bad64d203ca\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"561653b2b2a253e8\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"81b7360648a3703a\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"3b561285cc023dcd\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"050146fb98778537\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"69383a58c956216d\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"f113f2a1c4275c5f\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"e613a7dac10f4d4d\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"f30e181c3dd6c5ec\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"bd066402c1cd356e\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"da0c0e3e3d30257b\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"430ce7aa63669264\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"e1be6793b9b86663\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"4949833f0e11c34a\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"a113cd66cc9bfae6\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"f741879dbc159886\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"dc93fab28f73b5d0\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"bead17919c95b199\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7dc7b0b4a30f52bf\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"5f922e2d2b9086b9\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"22d4eabdc79d2c66\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"472c3a52ccb69b4d\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"61235f2ce7561617\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"92a6e6a3fb2bdf41\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"fb3ed9a3536e1d08\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"775dc365765f0efe\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"842be86717c271f0\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"fdfa1e3642737f9d\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"594a5c00b773967b\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"f255d012419d808d\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"0be179e00da249df\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"10a745ae141d9553\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"1e3c4c14f960ae6b\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"503dcee4701b396f\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"b9ab578e245e0717\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"63e106f0619e89d0\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"f6aa577f5c3c3a21\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"5d4ab91b6910f80b\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"1e819085ed20457f\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"1ca236ee73b3fe85\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"3835148bb83a8e38\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"253040e6a8300b2b\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"7c98cbe0f04f15e1\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"53702ba1581f5eb2\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"f9099d74369bbf1a\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"036c248435609ee5\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"3566c6d0a13b0ac4\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"f104f0a8edf0777e\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"c524f7fb5b9142b9\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"6867985500d0322f\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"c19dd3c117eeca1a\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"cfe446b0317960aa\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"fc9a66ae48be483d\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"8fbac44a6071b1ff\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"6357499b4dcd09ea\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"8d7d047c62926797\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"325e642d97d18c1b\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"75e605db163f7bcb\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"254135a6f5ba6730\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"8511efb320d5c768\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"555fb77b53e86ecf\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"dec3aad7ba193439\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"828a8da6a2ed0a8f\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"018955381679b86f\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"95a147d7478553a8\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"4f44417b9a5eaee8\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"48bd5679ac4183a8\",\"/knowledge-medium/src/plugins/geo/index.js\":\"3c0dda608f8626e6\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"f8413480a9dc184f\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"a2ebf23c32c9496e\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"ec70c1910ca9aec5\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"d54872d2513cf29d\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"40700f77ff7e3591\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"c92607c4bf842224\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"bd9e2b52416788d0\",\"/knowledge-medium/src/plugins/geo/query.js\":\"ef39660d68c5959f\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"fb4cde8d1e7eaf75\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"4a4cfa1fa1029f1f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"28987125add7b3e1\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"2f3d96e79cad118b\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"8ea7f33a6e2a4f13\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"4bb955555749494e\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"859ceedbc0e27789\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"4a33aa3c2175269e\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"b56bdd607a4ccc56\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"4216e9203ced43b5\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"2c3f0779f029e03c\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"230161cf0b768511\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"0c51f41db4175253\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"c229049c4df45a2f\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"b8980af2d579afa6\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"7a3719a995422538\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"4a4f3cc73f97e684\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"333ddf0f31654ec4\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"4a6632930c7fd0e9\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"0f8645efeccc1044\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"1d1c5839443a6bf8\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"dbb1298e83c83a3b\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"e900ec9766dbf514\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"2560842a7b54ea41\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"7eabd28322a48e4a\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"bacdb87556b850ae\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"730f5d5742c5b956\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"7a9591a298496052\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"09a11f8e77ebf74f\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"4eecc6d6d022baea\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"cd6dea2b39e2fc59\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"9a3cf52d78689d8f\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"e6d6377eded405a4\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"d64ac3379837f4de\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"ef19a65ffe41bf5b\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"67ed0d8dea0fb3c3\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"941106ffe0e9c662\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"de420c1d96793881\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"f4941708737edc0a\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"83a68f5aea5eb589\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"4b103475b1867d7e\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"faf565a1f9dc484e\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"c5fa49695d6acae5\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"4d47df49f621fd21\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"e644b87532d31bbd\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"1da05ca9c84b32f2\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"8a9f3299b87e1927\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"18c89b984ae32acd\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"361c3d61bb7d58eb\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"45055aaaabf3504d\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"6ecd46e6b2459c25\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"cc2355b906c1d7b7\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"5cc850a70a27ce49\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"399cbf81e5fe0b80\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"7054584f67d3a396\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"c0e83eb16fd7e12e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"856dbe7d739d905d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"aa38981bfe506832\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"0c04e29000e84129\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"27b0ddfadc8577fc\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"8488856893d640cd\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"dd24b4a548386d4b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"5827115a35653a18\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"146b03d7f2eb726b\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"9586d847761b409c\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6841ecc4e35a5f6f\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"24017a0deca6e1c4\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"2650ecf3801686ce\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"285be84c21a2512f\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"9fcc6c482813edb5\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"1e211f8f6dba8813\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"76ff2a301221cb7e\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"3ca3430661da2b80\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"df28086f9c32d2fd\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"08e1be98c6e91e1f\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"fb1a14e86da8f2c1\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"58292c5c848461e2\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"d0e92ea1e28f1e9a\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"f81aeae19cace7b1\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"631990c612451c31\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"87d5ae09e5623455\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"d577db9bd37224b4\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"e2b59c3abc90205b\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"b186cb8f2b5d8903\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"b317074c02686607\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"c0886cb18dda4d0a\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"87f5068595a60811\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"5df1664b27011035\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"0c0ac89430b022a3\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"18cb76bb528ad3d7\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"50e7e4d0ed41879e\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"d85edf098eb7e221\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"53dfdba7d21e16a0\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"c0835c0a4c21538e\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"26299b4caab628ed\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"0eba7c0be542c61e\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"a1473b45bff8015c\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"81bf6d597b5dd43e\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"1f4fe147efecb4c0\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"efb9cddbdb8a1d8e\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"de0e8d94becb4847\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"b08c2ce4584013bc\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"08ba907ac25ad37c\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"291416f02f37c008\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"994eb74505f1ddcf\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"a938eb0e38e10842\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"b071061d3f0b5db7\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"b5a85ff90bc1be95\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"b4fc101307603645\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"375b7189d85a298b\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"cc90df03b38175c7\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"e8e5ed03f468e32f\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"99b00b1c84ad5685\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"117500747259a1e1\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"5ae4ed0da6473331\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"4cfefbafc3fb8230\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"1c4cc5925d053ccf\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"75375c55ba6b563b\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"d9cf16d994cd0614\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"bde8344ad0c460ed\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"c3c27f1a074f6aa0\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"41e73b799e2a615e\",\"/knowledge-medium/src/plugins/recents/index.js\":\"ae0051a973b43fca\",\"/knowledge-medium/src/plugins/recents/target.js\":\"4d5844165156dd9f\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"8ffe2b657fbbcdb1\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"5080e70a9ef67168\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"fd484d9f25ed98c3\",\"/knowledge-medium/src/plugins/references/index.js\":\"3fb15d48a4084acd\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"4ef275cf182860a6\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"f5ccf7d1d323521c\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"8b4e5de3fd4fb097\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"33db1e37acb9bd1a\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"d2bae352e7c118c6\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"1774f2e1b55df84d\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"a4fc60748dfbfcfb\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"9b441ee22445a921\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"662e8203e6a80927\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"9591c7bfe7492545\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"aba27834dd7a1555\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"7f75ffa84d7b75d1\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"d710a7c1a7174fe0\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"61319e348746100b\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"ce8aed944abe4b63\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"b11cc461434b90a8\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"a366035a37569b36\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"9d6e41194c5f0d87\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"1ec43cbc38ceab72\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"ada0f791cf282447\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"86de4ecd8e025412\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"83a1881482a8e4d6\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"9f88abbf8892392c\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"2c105b4b2882accc\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"6f02115cb0bde74b\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"da794eeb9b51aeeb\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"0eff56ea9aaf29ab\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"bb933f88ac07ee11\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"4e7c28ef3bd11d87\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"8380969caf9a8139\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"93291bfc73451334\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"27e086edb02c7d3b\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"ec6b318bd2f03b5e\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"f917afa81a528f27\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"785d9097abbea7ee\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"bf251fb2e0f85a5b\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"f0289eb82d1e2e74\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"30ca347ba4240afb\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"a7f87e865aa63720\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"76f685a35c0fa68e\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"7993e1aae13a8f97\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"2fdd4a7c9699eeda\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"0f40ce8f89e3cf0e\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"ba31f61fd79ca6bd\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"b77bce323f433f33\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"64571ab98455be51\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"ad661a6cf1534fd6\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"2b444f0c8dbd39be\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"e415948ee8d13bf3\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"0800dcb44f70b0e0\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"c3720e78b68d309c\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"8807b078766ef9cc\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"43a321085d1eb8a5\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"d4464e9b2d34f860\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"e883173b8811f56b\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"40b4eca23b0f6e9b\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"ab06b303246a8b13\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"53f611e2bf807637\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"d35eadfaa354ca4f\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"0e81b99abc1f191a\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"53da0548ba4c3fd7\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"80294c9feac57eb2\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"8d578e41b0230c32\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"99c1d7dcf6777786\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"182393757623bd74\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"6d7c68d2ddc2dfdd\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"a38302d74c286a88\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"3dcc9da886f33432\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"91b1f9c0c4b42a4d\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"2ef9a6fb2c8add03\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"0701647a435711ca\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"55d70ef060df59d9\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"19f30400d250ac63\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"32c03b58c5bff259\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"3d0373c6f74b389b\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"5628839e55c158d0\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"3d92ebf34e963651\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"3cd3b148279fdb3c\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"cf18a34cebd8ab81\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"0b56e0c84e7fc9ee\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"1641a4ca6a8e3bdd\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"0ae9942f414c16f4\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"59d6bd4ad907c2ac\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"60c060ed3485c84a\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"5bb576733437f641\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"cbe2fa5a752dbd0c\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"b7bd57e993a769b1\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"b89bf23031f5ffde\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"3ad3d7295f6d06a9\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"77dacaa29b4b865d\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"a0c9d7b7daed4cec\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"67b2c4f3c05d9f0c\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"780099e8ffbecc87\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"37b0e027d5d0a498\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"daa9c76b0f610f02\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"7c47d98ec4f6c565\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"5453978c69d2a1a7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"602eaead455ad1a9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"9abe5bf2834dff62\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"585f1fb936e8c66d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"b4493a7d912e43da\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"06c84fa723df685c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"bb68dd4cca3e28c5\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"c753c62351351672\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"c2443a290fea24c0\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"d39688f70de86a45\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"24029c321f4af1d8\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"f93f9cd4b36bed52\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"58e4b576fa671dd6\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"a065a95dbb742161\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"49e52f2a5a2e94cd\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"c6fb72d2199dae1d\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"bdc8852fe1f7e9a9\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"c7e1bff79913e442\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"06f9e542fbd02ae9\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"d019b7c188b23b1e\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"b3d7dda26fdb5c10\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"2964dd999c37cfd3\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"b46a5a7c8fdfc10a\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"8ee1c0d6eb02de29\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"d0eeb8c1722d7145\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"4c053f52f06bc0f4\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"ba7fa336483919b9\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"82ef3b7b4335aa3b\",\"/knowledge-medium/src/plugins/tables/index.js\":\"bb9948913764adc4\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"57a6b73673b133d7\",\"/knowledge-medium/src/plugins/tables/model.js\":\"d9d4c97b2ed7de0b\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"2f0ac04b5196beae\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"79709743ba4374f8\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"2067f317459d8dba\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"ddee157acb34877e\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"0bf2b1c1342349b6\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"264e9aae7220565c\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"4a508ac34283d40a\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"65db6615ec7f2df2\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"9d85372e73bc4873\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"18a61028dc7cc83e\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"2114fc66d3ee724c\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"ef97e1247d651ff5\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"781c6050c19a7161\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"f8262b0d3894ad17\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"8140a8de9633d9a7\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"c0824d6e7d05a2d4\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"b2692281f4736722\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"3a3f76a90833a915\",\"/knowledge-medium/src/plugins/todo/index.js\":\"ee99147020d14559\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"86d44604151cfccf\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"1cc4b5537bc82a7d\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"1b22c10590d11958\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"568045d8b81b5290\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"16666019299b4a9d\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"3b097d58e8a85d73\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"4466ca1961f06415\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"a2de70639ca1c530\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"1cbb4fbf135d1a49\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"dbb48a5ed4af65a4\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"4e32c0b5493ffc98\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"b72de0b54bc17acd\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"87e83e41a9b83c6f\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"4b34e6cb99502525\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"4e1b8bc10821e698\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"5711615f350c131c\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"9f4a5868a3629840\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"b56df8f4aabc348f\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"75f0912b548a653a\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"0799d756e2316ae7\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"122f43adbc834826\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"1085d13c2831e824\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"15a530689a05bdfb\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"b1e51e1d8aea784a\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"a7478d4e0790eb7e\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"2ac06176ffc24ebe\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"3baa259f58dca7dd\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"fc9ae4528a9f64d4\",\"/knowledge-medium/src/registerServiceWorker.js\":\"fccf093a6c8ec014\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"d31faaee7d3e6284\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"85da5a830c839718\",\"/knowledge-medium/src/services/authStorage.js\":\"fbac694726b4241f\",\"/knowledge-medium/src/services/powersync.js\":\"491f93fca2f14a13\",\"/knowledge-medium/src/services/supabase.js\":\"c8ea9172227d7df0\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"c40231e3d5cd66d9\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"16fec8e39259b9d8\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"f95803c860f722f7\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"534de125cd65ce2c\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"9a4ebd70acb0034e\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"b7acae1ef2868308\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"e033879187a1f517\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"1d7479f6c54d76c2\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"6a2da34472915c19\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"c14e38ee375e50a0\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"6ddeafef0f198dae\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"082f07d54b72a972\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"2716a1095f4246b9\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"ec1b176c6cb1014a\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"6d17b21940e8e490\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"888c640254497800\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"3b614a6208826926\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"b683190662807989\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"a1cf7923ad50e7df\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"5c2c0d5abe8c09b5\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"52373cc2f2bbd2ce\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"78d72a36af2441a7\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"2e43c20720726253\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"528103e2cd8b01be\",\"/knowledge-medium/src/shortcuts/types.js\":\"ecef003d1eb6f53b\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"7f3d61b21f76d882\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"206f28a3d87a5e23\",\"/knowledge-medium/src/shortcuts/utils.js\":\"862fc12db0a103a3\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"351bc0d5e40824d4\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"5e667aa5b8911131\",\"/knowledge-medium/src/sync/byteTransform.js\":\"9614870729e22ca8\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"cfe53be6e20475ca\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"9aa36761ccc0eb96\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"7cabd18500a38162\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"32bb76aa4bf0209c\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"810ca34b4fdad47f\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"07e86db8e16a7fca\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"f602f29d86d198e0\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"d9bbd418ca02fce9\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"0c9a21397216bd61\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"001641305a248bd8\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"882dd3a6aa20e316\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"1a093d0e0dfb268e\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"ac7b082c21acf7f8\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"35851a0037bffaa7\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"7c9f0249859b213f\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"6d3f64c06769814d\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"3394fe934592f00b\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"d945d210555dfcb7\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"1de8e4a98bee1790\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"f369961a7bd63fa9\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"073bc581a287a701\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"e3251583dca2ea4d\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"f490282ebe2a34b9\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"c96f671c212d4cce\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"bbe418011a040d36\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"060ebc488b2e3d2c\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"1dce0399471df24e\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"9248df41946d1470\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"b59e8f1f6f01ab52\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"53554fe73d49eaaa\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"4d118bdf646392c0\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"c71cfd80cb00ec5e\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"c27a353a0d812645\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"8c689b46b1d69e62\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"f856c603f46dee89\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"89aef6547806196f\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"85cbf1cfb9db230e\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"b59c458d78d06925\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"e38dcdc2c2f3ecc4\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"ec17b248c858e111\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"364926666826b2ba\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"e1d481203505ebfd\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"b56290f2a0232e36\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"852f222e5c94013e\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"c8e99c5d3ae74d3e\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"5899a2da5f0828b6\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"87b7cee166b9b15e\",\"/knowledge-medium/src/sync/transform.js\":\"2abb8bce1402e3f6\",\"/knowledge-medium/src/themeBootDefaults.js\":\"eead52362e1cfbe5\",\"/knowledge-medium/src/types.js\":\"09193d72d564323b\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"df002ae4ffcb097b\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"f2d49c8aa6f4c90b\",\"/knowledge-medium/src/utils/array.js\":\"f5a9a575c56ed225\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"68b003f5e61f324f\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"c33ae36acea22527\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"50b69f9481dcdd03\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"91f9449e3af04d9c\",\"/knowledge-medium/src/utils/callbackSet.js\":\"0854c3780ab61b7c\",\"/knowledge-medium/src/utils/clientId.js\":\"fca5f28ae3ea6fa0\",\"/knowledge-medium/src/utils/codemirror.js\":\"0defe3fc554844ba\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"08da5e67f4eed601\",\"/knowledge-medium/src/utils/copy.js\":\"777f6ccb02a8a7f5\",\"/knowledge-medium/src/utils/crc32.js\":\"001f84d594bdfcbd\",\"/knowledge-medium/src/utils/dailyPage.js\":\"f65e45491650cd5f\",\"/knowledge-medium/src/utils/dbForensics.js\":\"22d60acd1c059ba0\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"8adaecf180b23d76\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"77436b8f478ecd4c\",\"/knowledge-medium/src/utils/dialogs.js\":\"6af049d0abdbbd34\",\"/knowledge-medium/src/utils/dom.js\":\"ad6fef6bec927c5c\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"21c0af7413f61871\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"56a03141728c8089\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"27319f32bb75a255\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"1b7547c35405e6d7\",\"/knowledge-medium/src/utils/flipSlide.js\":\"efe712bad58bf0a5\",\"/knowledge-medium/src/utils/fnv1a.js\":\"f8b737124bf443e3\",\"/knowledge-medium/src/utils/formatBytes.js\":\"e7c3f40b4f2eddd1\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"066710c837cce518\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"26028490f137fdc4\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"28b19bd3da2ac0af\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"7d577e563314eb0a\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"43362106b2357588\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"81c6151d660d3896\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"bebd976a9612ac98\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"5b633267a098aee3\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"52088052f92de9f9\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"dcb628d9852564f8\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"221179c1db044b81\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"d9d040a94a40047a\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"aea45b84dc8874bb\",\"/knowledge-medium/src/utils/markdownParser.js\":\"9f2f6f7c806e5e94\",\"/knowledge-medium/src/utils/memoize.js\":\"7396ee3e275a9122\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"061dbbe14b9f3058\",\"/knowledge-medium/src/utils/nameList.js\":\"4262b3bdbe1ddb23\",\"/knowledge-medium/src/utils/navigation.js\":\"cf67fc247c21b384\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"9e5668b0993f7f37\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"48c2f9e0f9126713\",\"/knowledge-medium/src/utils/panelClearance.js\":\"8c3b84443102ad6b\",\"/knowledge-medium/src/utils/panelHistory.js\":\"5df1d7156ea3e2ad\",\"/knowledge-medium/src/utils/panelLanes.js\":\"c1778b9b414a8151\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"058405d5da9c8e38\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"50f56748ee8f30ae\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"97dc13088e554fbf\",\"/knowledge-medium/src/utils/platform.js\":\"57b91e749bdc5309\",\"/knowledge-medium/src/utils/pluralize.js\":\"d4c892c26b67cb8e\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"87082fd59907d6e1\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"cd78273e9dbf2a6c\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"14632952fcf5d0f0\",\"/knowledge-medium/src/utils/react.js\":\"450e42e506d27074\",\"/knowledge-medium/src/utils/relativeDate.js\":\"302418a3f49aeef9\",\"/knowledge-medium/src/utils/relativeTime.js\":\"bb249107901d0f8a\",\"/knowledge-medium/src/utils/renderScope.js\":\"c444e073115c63fe\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"4895a93f7bbe9b0d\",\"/knowledge-medium/src/utils/routing.js\":\"857f4a45b741a8ad\",\"/knowledge-medium/src/utils/safeMode.js\":\"c0113581f2585b98\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"69ab60dbf74742e9\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"139a72a7d4cb0996\",\"/knowledge-medium/src/utils/selection.js\":\"08b08e43d9363231\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"54c9b99d37dfcbab\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"99188b28a223021c\",\"/knowledge-medium/src/utils/state.js\":\"a9080182b465356e\",\"/knowledge-medium/src/utils/string.js\":\"eee971a8ede1d8da\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"f9b4fbd3783fdd3e\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"9f75b4ad029baa70\",\"/knowledge-medium/src/utils/toast.js\":\"e6079eec26579bd4\",\"/knowledge-medium/src/utils/toggleStore.js\":\"fe5ddc88f8cdbd57\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"ea0d68a8af1a7b20\",\"/knowledge-medium/src/utils/userActivity.js\":\"b2778798a4bae05f\",\"/knowledge-medium/src/utils/viewTransition.js\":\"0c0d96932629eb12\",\"/knowledge-medium/src/utils/viewport.js\":\"a4ed62cd43b529ff\",\"/knowledge-medium/src/utils/webLock.js\":\"37730546aba41eb6\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"f50e01328bc034bc\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"5ba7ea5cebe4652c\",\"/knowledge-medium/src/utils/zipArchive.js\":\"67b4b5ffa4bbaa66\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"bcc1ccff073254a9\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"420c1777e17f09de\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"a43f35344edfb6ba\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"7fcdbf040511ceb2\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"6230c6268a8d1c00\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"5a16d885590e2671\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"147f154576793805\",\"/knowledge-medium/src/vendor/react-dom.js\":\"4ee5c1dc54536f15\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"086db1f7ad8063db\",\"/knowledge-medium/src/vendor/react.js\":\"fb3df866eccfe313\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

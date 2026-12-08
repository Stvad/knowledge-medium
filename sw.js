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
		buildId: "bfee7a61f1ba-222085df",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"f738fd9b90ca6d31\",\"/knowledge-medium/index.html\":\"f738fd9b90ca6d31\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"263d920369ec2607\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-BB0-iy1A.js\":\"7fa54ef75358dcef\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"de86f1fdfa7d02b5\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-B_5ViGUo.js\":\"9eebbfbcba1ea475\",\"/knowledge-medium/chunks/FacadeVFS-BzDmvS83.js\":\"5bbc35912f2eab43\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CFdcuRaH.js\":\"40d040ec62a14ebf\",\"/knowledge-medium/chunks/MemoryVFS-C6kQj3iB.js\":\"48b71749c856d357\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-C-7Qc1g5.js\":\"d6f2122b60729384\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-B1qEkuhc.js\":\"0faa701e59924a64\",\"/knowledge-medium/chunks/Preview-C6fcHCSd.js\":\"1b35dafcda8f37ca\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-Dwl7SsPN.js\":\"9369eccc144a5195\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-G5XPUYlE.js\":\"1ab989a1560ca482\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-B51rwCU8.js\":\"26a763d294eaf5ad\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-R6eYw9Z-.js\":\"d50df1bfd9cfedd9\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-B8-c89v0.js\":\"1f5449dae83cbc2f\",\"/knowledge-medium/chunks/react-Bb8CJfCt.js\":\"4bd96c3f8ea926a3\",\"/knowledge-medium/chunks/react-BuVR2QEx.js\":\"f368fc6c773b825a\",\"/knowledge-medium/chunks/react-C3nVaKVn.js\":\"1617b6a2616b6cd0\",\"/knowledge-medium/chunks/react-CX706_LI.js\":\"726d7e3b1d303d4a\",\"/knowledge-medium/chunks/react-CoqkbW20.js\":\"89b0bfd8044407eb\",\"/knowledge-medium/chunks/react-UglaHxgH.js\":\"b3d89fb8453e99fa\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CxaF2kqA.js\":\"e903e7fb29cf65c4\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BzV2kLQh.js\":\"df36e99641dbbcb0\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CoYv3sVZ.js\":\"2ea20734a356dfdf\",\"/knowledge-medium/chunks/react-sENL6DR8.js\":\"bd0b4bcaba39f8d5\",\"/knowledge-medium/chunks/server.browser-v1tMfWe4.js\":\"5e153434eaf925ab\",\"/knowledge-medium/chunks/textarea-ConvSRtG.js\":\"223504cca59d2109\",\"/knowledge-medium/chunks/ui-C81O4Om7.js\":\"40dbcd7534eee05e\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"2cfde8c26e405965\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"0112ab68bbce63cb\",\"/knowledge-medium/src/appUpdate.js\":\"9cabd79d670ff9a6\",\"/knowledge-medium/src/appVersion.js\":\"e65272bb820588ea\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"de5c09ffd549acb7\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"d31fea23ed0a626a\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"0fa273ae81be7e54\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"edf7656515e9bc73\",\"/knowledge-medium/src/components/BlockComponent.js\":\"b857578e4b142420\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"f08162399c57cda9\",\"/knowledge-medium/src/components/BlockEditor.js\":\"e8765f93923cafd7\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"335f71e7ba0db4f8\",\"/knowledge-medium/src/components/BlockProperties.js\":\"083600c77a2d1082\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"843113d0a09498c6\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"732b93d7432d3777\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"dc8f13f94466dab5\",\"/knowledge-medium/src/components/DividerHandle.js\":\"7bab5c70ec5d141a\",\"/knowledge-medium/src/components/DraftEditor.js\":\"8c0ae9fe0586aaad\",\"/knowledge-medium/src/components/GutterPill.js\":\"0b2eb60eab194b0f\",\"/knowledge-medium/src/components/Header.js\":\"1beb67499d1589ef\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"1318a740725f4081\",\"/knowledge-medium/src/components/Login.js\":\"c7b37d9848894524\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"82e928794916a83a\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"7b5452e530529e90\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d57846a122617e71\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"4196a8ef1caa047d\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"26eec6f7bb950871\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"1c2a77a745297a53\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"514c7decade10c81\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"a8751672b746a65b\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"9261c678aad65dc6\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"f1feb573bbabecf8\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"3208958d8588bd46\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"a2637cd0381fbe4f\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"8c0b92d391abb233\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"c4354db1b6f29a12\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"e7961b4fad9e9c5f\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"22105304f471bda7\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"e125eb46a05fbad9\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"2b979c74aa078f68\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"68c428105b82f129\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"65595fb69e4cd59f\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"a84e85025839bf69\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"0a8751f277233864\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"6be167ae819b1e81\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"60e269303fbd37c5\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"115899334ec7a61e\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"4d8d25ccbec4ac06\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"a56963db84268ddf\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"0600ed8c017dcf11\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"395bf6ea73c55e7b\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"4f05e72c7709c0be\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"750fc94204001f61\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"67c4aeda43d65327\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"551d388deb3bb27b\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"567ee6ba0d7448dc\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"a7cd4d0aced33a76\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"da991c070b1c656b\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"2d9dc6ee736a23e4\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"18281446927151da\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"90b69ce33df04c4d\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"56e4eef562c3f00d\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"e2d20d6ecb52cc9c\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"30eb2bbcb6a51b41\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"b06d39d6dd2250a2\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"b00059afa93a7c7c\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"80a3a76ba2bc69f3\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"494b9c4c97aaa449\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"3e56092128e6c557\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"e7393fa5f395e3b9\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"a8a0949fd584e68c\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"44feb45c2267599d\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"421e50b600fb4674\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"37626b3fb1c52b36\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"dbfef078cc95ea23\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"b85f2ced8b4439e2\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"bf7576a8f98d436f\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"28e534d6b958fc3c\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"389b0944b75c1b06\",\"/knowledge-medium/src/components/ui/button.js\":\"3e42b14f09b5c911\",\"/knowledge-medium/src/components/ui/card.js\":\"9d5a0b9848a327c3\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"29b47c8792104848\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"dd31be0258dfe307\",\"/knowledge-medium/src/components/ui/command.js\":\"88aa795898a4e7bb\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"618a5f8f77ff9b29\",\"/knowledge-medium/src/components/ui/dialog.js\":\"628f023742624464\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"23a13f2b0feef335\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"f96a1c11bc744539\",\"/knowledge-medium/src/components/ui/index.js\":\"86fec1013412ed52\",\"/knowledge-medium/src/components/ui/input.js\":\"3b40d30a1b1935b2\",\"/knowledge-medium/src/components/ui/kbd.js\":\"8ae365d14b2de7fd\",\"/knowledge-medium/src/components/ui/label.js\":\"dbaf16ca82b12843\",\"/knowledge-medium/src/components/ui/textarea.js\":\"8107b7c91f6b225f\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"ef5f12bc337a7bb6\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"0ae8d3558bb2e82d\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"e7b4d13d164872d5\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"bb2c47a17ca5883d\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"c2019cb8c99f95a3\",\"/knowledge-medium/src/components/util/error.js\":\"a2e16a30cc33d002\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"00d068d410110056\",\"/knowledge-medium/src/components/util/suspense.js\":\"b0360510d30f72b9\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"970f7fd93b5cf669\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"6471ced02bb7378d\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"aef96048a29fbf17\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"9441afc8612db99a\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"f29de5b455fe96eb\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"dcc916b335e164f7\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"8a4261318ebe3295\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"c763bbcac32850b5\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"0134c7a204df20a1\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"fef99d88384fceda\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"83c1201e6497cf67\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"1924c2d8f2bc1f88\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"86c1ac201857ca76\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"900efaa0934bb652\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"89335f2ece4569fe\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"e428fe3bda74ea5d\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"f27f2c644f9bf243\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"8a48817817e88881\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"5524ab810e8a9a61\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"17580e5b53be0df5\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"0d9639258d0469ab\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"04c4179bac3d0458\",\"/knowledge-medium/src/context/block.js\":\"efb2009f37990910\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"6c30eae01ee4e674\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"22bc0c5cfda705da\",\"/knowledge-medium/src/context/repo.js\":\"401e16b2c3fed203\",\"/knowledge-medium/src/data/aliasClaim.js\":\"15ff03467517d535\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"56bd58fc12805bd9\",\"/knowledge-medium/src/data/api/blockData.js\":\"f7a4a656d6553adb\",\"/knowledge-medium/src/data/api/blockType.js\":\"1d8f0187994f14f7\",\"/knowledge-medium/src/data/api/changeScope.js\":\"b114ce9df384a78a\",\"/knowledge-medium/src/data/api/codecs.js\":\"5572d7c569f2491b\",\"/knowledge-medium/src/data/api/derivedData.js\":\"8304270e5efdd569\",\"/knowledge-medium/src/data/api/errors.js\":\"140b69bd1101f634\",\"/knowledge-medium/src/data/api/events.js\":\"a169aed28048e49f\",\"/knowledge-medium/src/data/api/handle.js\":\"4c802e847ca9ccb6\",\"/knowledge-medium/src/data/api/index.js\":\"d87c18765f247626\",\"/knowledge-medium/src/data/api/mutator.js\":\"9f502a2021fc6aed\",\"/knowledge-medium/src/data/api/processor.js\":\"79ed05a31ccb49dd\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"1379988f8638f9e4\",\"/knowledge-medium/src/data/api/query.js\":\"5c105e57e5fe5687\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"b2aa279122f41eb6\",\"/knowledge-medium/src/data/api/schema.js\":\"4c802e847ca9ccb6\",\"/knowledge-medium/src/data/api/tx.js\":\"4c802e847ca9ccb6\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"67ffaaba433a4935\",\"/knowledge-medium/src/data/api/user.js\":\"11bde19020b827e2\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"d7486a9022c90ab1\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"de583769fca7c525\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"0f81f4da5b2b0d34\",\"/knowledge-medium/src/data/block.js\":\"35b4ad9d8ee4e41e\",\"/knowledge-medium/src/data/blockCache.js\":\"b04bf5fa8636c56e\",\"/knowledge-medium/src/data/blockId.js\":\"5de8d78288734412\",\"/knowledge-medium/src/data/blockLiveness.js\":\"b959c563e731b186\",\"/knowledge-medium/src/data/blockMerge.js\":\"a686e77aa3b4f13a\",\"/knowledge-medium/src/data/blockSchema.js\":\"017fe22517d986ee\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"0d4fd23580f58475\",\"/knowledge-medium/src/data/blockTypes.js\":\"f30154db8bd53253\",\"/knowledge-medium/src/data/childrenView.js\":\"4ed01da7a6a72bd4\",\"/knowledge-medium/src/data/clientContext.js\":\"b16221ad6c023314\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"72ae782c2688c062\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"e9079bfa39a88d9a\",\"/knowledge-medium/src/data/derivedIds.js\":\"bcac1fce81e1a8f5\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"28a172c14f1e7853\",\"/knowledge-medium/src/data/facetBridge.js\":\"a7b7feb53491431f\",\"/knowledge-medium/src/data/facets.js\":\"394a35cd70b2e398\",\"/knowledge-medium/src/data/globalState.js\":\"1b7b3cdee1e766fc\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"b322eea3ce4a1dfd\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"4fcc003411d2d869\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"3e0050410462247b\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"7f1f014f2cf058a5\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"feba21267755d320\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"8779b72cc29afa16\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"63ac0449c252a18c\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"da097ef800f9257d\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"9ffe6be03cfc53be\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"1db6302b33d1c170\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"4126921d6c954170\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"7c59a34a5b22c441\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"f9868904c4a524e6\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"9bfaa70b120a46e2\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"608feda0f26d0263\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"bf8252f2a20231f2\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"be99746501d20afd\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"291f377b192e1932\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"66c10991ed962e43\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"6c36a9cb7e8e05a8\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"8c5c5ac628f108af\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"634300567818dcf2\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"371158900d53c6bf\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"906f1b6a42e2e90c\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"38172e4651d4a057\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"9f886e1678fe0b57\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"3a03a00a8b3d9adf\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"71661f774d92056a\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"091ef00b02772704\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"9d5ea37199515ede\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"0cb1f0baaee3d020\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"b777ab6c7274ee1f\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"b43a578a04808c11\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"1f5798483f048d0b\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"ca0c5edd85c9822c\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"bb003d1480d104f3\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"aa050d614b43e3d3\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"115ba4851d3cccc3\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"d56ccec02ea276d4\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"ea060cd8cda08e8a\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"68dd14294fae5ac7\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"a17b07d19056fba8\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"8eacbc84ef8445e3\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"2786de337a343233\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"0d6ce07b3ace49af\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"73d934e36f538e1c\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"a2bdca00acab688b\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"f1cfb96816ca417a\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"88d38a32368a26d7\",\"/knowledge-medium/src/data/invalidation.js\":\"822ffce915651ee3\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"c628b9e5ce563164\",\"/knowledge-medium/src/data/kernelPage.js\":\"758ef564fb30b87d\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"0b97894ac134c45f\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"a1adba57369ac937\",\"/knowledge-medium/src/data/localDbStorage.js\":\"b61107e3c7baf0b8\",\"/knowledge-medium/src/data/localDbVfs.js\":\"68bcea2d70d214bb\",\"/knowledge-medium/src/data/localSchema.js\":\"f12b389f4566e778\",\"/knowledge-medium/src/data/maintenance.js\":\"db007545e2d574b6\",\"/knowledge-medium/src/data/mergeProperties.js\":\"4b27bd6bd6a0bb58\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"1c4a2b375c9e3b10\",\"/knowledge-medium/src/data/migrationsPage.js\":\"6d8c96103bdf4028\",\"/knowledge-medium/src/data/mutators.js\":\"d4fe8624e88190b6\",\"/knowledge-medium/src/data/orderKey.js\":\"6848b10027843a35\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"476ff9fff15d0edc\",\"/knowledge-medium/src/data/outlineSurface.js\":\"666b7f50f016b8ec\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"5fc73ecac18ff5de\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"fa4ca3856d9bff0a\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"c7e86e3b24605c51\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"5f0b5e079ed2695f\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"5ec13f535e66f975\",\"/knowledge-medium/src/data/properties.js\":\"cf2b78e8694ddff2\",\"/knowledge-medium/src/data/propertiesPage.js\":\"01824b3b907173ce\",\"/knowledge-medium/src/data/propertyChildren.js\":\"f7d809ede77c6819\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"e66229e29e224319\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"9bf575611cfc613e\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"fb3621fb5693a722\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"c8b9364ce54f9caa\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"c5705de8b6d72cdd\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"763bd584e3a950a3\",\"/knowledge-medium/src/data/propertySeeds.js\":\"8d9cfa15cbb16a72\",\"/knowledge-medium/src/data/recentsPage.js\":\"96a0adecd4e61085\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"3079e861c83926fb\",\"/knowledge-medium/src/data/referenceBlock.js\":\"98022eeae847204d\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"1a086d3563bedbcd\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"8627c0b77618417c\",\"/knowledge-medium/src/data/repo.js\":\"56f9422a946239c7\",\"/knowledge-medium/src/data/repoProvider.js\":\"4388ff507106d26c\",\"/knowledge-medium/src/data/rowProperty.js\":\"3f3d82dda1ee91a8\",\"/knowledge-medium/src/data/searchFilter.js\":\"e8bb7cb1a6085d86\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"52e2b3ae45469a9e\",\"/knowledge-medium/src/data/stateBlocks.js\":\"3238ded5dfea0872\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"fb724dc0f193d8ae\",\"/knowledge-medium/src/data/structuralInsert.js\":\"bebdbcadd5d2fb67\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"a3dbd68f15330a48\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"c1d6ffc999362a9b\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"d4108a3a7cbf6347\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"eed9f0a907141678\",\"/knowledge-medium/src/data/targets.js\":\"b971f07b6ed2a1d9\",\"/knowledge-medium/src/data/typeColors.js\":\"945367e08122cc64\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"9070df430af664d0\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"ccab90438a364df0\",\"/knowledge-medium/src/data/typeExtraction.js\":\"4df8b92479fdced0\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"52706b733bd93a12\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"3c6c95a1a99a2cea\",\"/knowledge-medium/src/data/typeSeeds.js\":\"51df5fdc3399589e\",\"/knowledge-medium/src/data/typeTagger.js\":\"9d28a0d00d9e8052\",\"/knowledge-medium/src/data/typedRecords.js\":\"87404d4ba47cbd0f\",\"/knowledge-medium/src/data/typesPage.js\":\"c47062c40108214f\",\"/knowledge-medium/src/data/userPrefs.js\":\"1b1b24b0cf7a0e9e\",\"/knowledge-medium/src/data/userSchemasService.js\":\"b86582767aeb7905\",\"/knowledge-medium/src/data/userTypesService.js\":\"ad3bdc5077a780f6\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"855c2251cc58236b\",\"/knowledge-medium/src/data/visibleChildren.js\":\"6e648acf8d22122e\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"67b86c1429b2d192\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"91c6537bccd6fa27\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"4d8cc0890b25501c\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"4020a15df847a48b\",\"/knowledge-medium/src/data/workspaces.js\":\"11e3930fd2c45c06\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"2db04feaeadee927\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"b243f9145aee911e\",\"/knowledge-medium/src/editor/atTrigger.js\":\"717baafdde8efc35\",\"/knowledge-medium/src/editor/autocomplete.js\":\"1017ad81f42e478c\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"b5319701040e1707\",\"/knowledge-medium/src/editor/contentFlush.js\":\"cbee49be212cd8c4\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"844b459e15519aa4\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"89ab1746ac40cf59\",\"/knowledge-medium/src/editor/insertImage.js\":\"d327cc85c961cea4\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"7bbe1ee8bcfd0593\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"a43cee258ad5372a\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"2a7866585d1e3fdb\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"3918a9a425a31386\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"c569884a26f632b5\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"d484f360c7f3313b\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"1790bbd06853ef55\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"9638fb3d9993e8ed\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"40aa1b292d3c7a18\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"f1e44a3ef00cda7d\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"59c717c94e2d21e1\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"19e9a875f86e2d8e\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"104bc8eca92e2066\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"8fede5fcb607d74c\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"a98c7d83f2783dad\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"22a6529f02925f7e\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"6a92922cf2543ff1\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"b0690600554b45db\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"aaee113ad39d7f3f\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"3edc3fa5a44b11aa\",\"/knowledge-medium/src/extensions/core.js\":\"770dcf672977ab87\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"3a2e71689c7d0395\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"01a2bb1c8de05745\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"8b2613cfa64baad5\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"7db5045aa8e41fcd\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"2993838434d902d8\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"79e4b2777aa9c64b\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"d0789069eda2ee41\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"1c12962c584dbc5f\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"662f70f5bea69bbd\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"a598bf8a229b702b\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"3b03acd080e328a6\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"12310d614208067c\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"17a66a8b962cad02\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"ed4ecd64a5c77f8d\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"72ae89a7c2715c73\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"e4f705e888ba16a0\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"aaddef39c7328d9a\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"0fbc565fce636c32\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"2fd08b064f0d8b67\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"a8cc2ef27360383b\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"dfea1835a5b176ab\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"e57f03bbef7f9e76\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"06b8f101ad102ea9\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"6c70bbf21a78a939\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"576c43dc1bad20f1\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"a9a99f524fbe46f1\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"f9edb603af9984f4\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"a1023c241dcaaebd\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"62133f950ee42c4a\",\"/knowledge-medium/src/facets/facet.js\":\"bb59b2be1996c706\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"262bddc08902b5c7\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"511da50fc2f40a68\",\"/knowledge-medium/src/facets/togglable.js\":\"2d2d9970ab36ccd8\",\"/knowledge-medium/src/facets/variantFacet.js\":\"838b25385500fc21\",\"/knowledge-medium/src/facets/verbFacet.js\":\"de4fd1aa96bc6da7\",\"/knowledge-medium/src/hooks/block.js\":\"7152d9b7b726208d\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"d21a2f4d210e8f9c\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"fd14432c5f071fe1\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"89e8ec72d5e759d8\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"c14ce26b7a2570a0\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"c6fdabdec0cbd3cc\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"0710b041eb718434\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"c940801fc1320ae6\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"363fd481b4f2bd06\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"534c1a76536b8dca\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"6466e1e7bff87c1e\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"7daebce6e165d2b1\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"74741d8bfa19ccb2\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"cc62745ffb747130\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"4da147b4c306cdc3\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"3c7fa12779a55fd3\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"55d01ef4cf8a49bb\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"0e1bdb45c41e8c6e\",\"/knowledge-medium/src/lib/utils.js\":\"f407699c779cb7fd\",\"/knowledge-medium/src/main.js\":\"63e6596280ad8ebc\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"37731899e8814053\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"7a9b27c65f31bdad\",\"/knowledge-medium/src/markdown/context.js\":\"1557ffd558067a09\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"df3067315fd597e8\",\"/knowledge-medium/src/markdown/extensions.js\":\"315acf0b85191b9b\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"5315a030f0184f91\",\"/knowledge-medium/src/minimal-editor.js\":\"1dba57deae9d88b6\",\"/knowledge-medium/src/paste/armedCut.js\":\"c7a1b2b61b045135\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"138c79c6f4cf48ee\",\"/knowledge-medium/src/paste/clipboard.js\":\"52593a478043f611\",\"/knowledge-medium/src/paste/decision.js\":\"29500897ea758318\",\"/knowledge-medium/src/paste/operations.js\":\"535f01d40c8509b7\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"39fad24009ebfa64\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"fa7a95180847e084\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f50540819567a40e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"92f6f55602da624c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"570ebdfd0dcc5091\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"1e3440859ba6951b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"ad8b19e3a99eec8c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"fe7065da5796fd76\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"73e1821bacd6bd31\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"1f340248d90e4b15\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e3dbb87adf8de64c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"43155a40c4e7f4bb\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"5dd43ccaaa4920e9\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"708b87049a20b337\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"aae77240aa89c410\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"878feebb42ca27a7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"8a9c4f6918557fc5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"a561ee4ca78f76ff\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"03f92f80defe7f92\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"10e02892274e0371\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"c35bb18fc3f46843\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"d3e9a12458309b26\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"675b3755cc64adb4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"b8ff3692848288fc\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"43c365ee4100383c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"440967f28c1ebe55\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ccec0f1ee37626f6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"5bed8da79a7c6e6e\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"e4dc6a7562ccaad2\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"a379e3f51e9050f9\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"96de01d0993e3a2a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"9348bc1e4dea869a\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"bc0a057e68cdd332\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"3f4663d45921c60a\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"5635a722f06e576f\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"723353e5fb46dc02\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"a0f211a1eac7109a\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"255da12049db2241\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"93ccdd627a71aea7\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"c1313f94412adc66\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"04a0bfe8f5522e91\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"2c7d87f48691ba0b\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"a25e89a95e9bf87e\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"5bec32f3a598b308\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"802980a1b3f286c4\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"e5ffcdfb6711e69b\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"7fd9f44fb2544cd1\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"7f608f9c57a4aea5\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"492492372e84b01c\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"7e461e2dbd10497b\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"c78b60733a3ad2e8\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"09bdbc1ad9bb4f6e\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"aab174c07c44ddf0\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"e366cb27a0e1aa7b\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"70d8086b25ea7587\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"41e53170de9d480a\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"558a7b948de2fcc8\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"fe9117ff8a7bff9e\",\"/knowledge-medium/src/plugins/alias/index.js\":\"6c3740ec93f50454\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"965df83c0ed9f4cf\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"e7b73cc80a743d57\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"7930b4ed336a1ab5\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"d64078b80609a0f7\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"de4e140d006a2e17\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"d9fbaa280aff5042\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"89ce210850b91094\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"6217ffcdbb599097\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"177a57167d5605bc\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"44d8d28482a38ace\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"762ac185a1328c0c\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"ab9139c2661d5e3d\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"6dbed3fba8344022\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"cfb7eb9306b839ff\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"42e9d67021de889a\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"78e00239a81dc5a6\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"18a61eba7e3cbe88\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"dd83a98077393f29\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"a5532a918a91a682\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"3d875c8df697eca1\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"2d8857ee8f8fb68e\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"43826460bf44ce1e\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"c42e6236d7e7f12d\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"6745acf77efbf32c\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"93eab3636b232cb5\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"f007a28008ae12cd\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"a6597fb4db7d4c64\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"655d10b33f9eba77\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"849827780438de1f\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"ea0f71caf854da87\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"af63c01f0387582d\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"b5e47e1793a05982\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"07a79119434835c3\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"67b5cc5f290d0138\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"48e2c7e83ae33525\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"837a29483ab792d2\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"5d58f4cf5add87f8\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"94de92b98ca79375\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"dfd59b079255225b\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"d1a65ec3a446ed90\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"ef3b0305af337f62\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"4074b4926f5da3e3\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"0cabd2f8cf26a2e0\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"77a874d1c4e1ddab\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"c2df286e07d88f4c\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"c6b3449759be5001\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"d1d4d3db1d600197\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"8eb1314f2bbc037b\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"71a2e0b7bcfbb1e7\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"4a21a29d45574243\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"610b12ef3725296f\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"78e20f6b0a4ea46c\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"6465bb9661772bed\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"44bc2dca9f483f51\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"8b61cb1d2715a0eb\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"7966c5feab74873a\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"a625668ddb42ceed\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"33281e203411c853\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"b763ba1c0e39ad37\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"9cb6402f8b96fe3d\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"6053e015d950ba75\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"34dd581a585b7f3f\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"588fe4e3c333222f\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"5d0949026cbc622a\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"52f1e14bbf426199\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"b4eb022352d4d731\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"f2586a0d95c2980b\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"3d070c88e083271b\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"59e71c4ee2c25f34\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"d6b278e71512ca15\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"0a010fa5000763e4\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"483577c31d6ad2a5\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"cb4f815c5e08556f\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"22faa6e49d217668\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"1a254c4b08194ed8\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"7ed87ea73050eb0b\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"581a268318f8ea25\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"227613cdbf4df7b5\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"9e08133d7dc10b95\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"860b8f512ff1c753\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"6a0bb873fb98f372\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"d17c565a4a73e023\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"729e3dfff0a8a46a\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"7aece26e4d1ea996\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"758a5cdcf0b0ad20\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"378b8c0541c7c20f\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"29c2749f4963ca91\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"b430b2232e069fdd\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"223e911f750463f3\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"8b9403f3cf421dee\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"033ab1e3dae8f021\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"dab952aac81b66b7\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"05ccbdec71d900dd\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"0a66ca4ba10a59c8\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"b6d484d178b36a8f\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"942dac9b7fe11b24\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"1eadd0b15ad68b13\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"e50ff769ce5b2640\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"2deba2bc200f227c\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"d53c5c72e7a05ab8\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"4f62e32e21ef2c5e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"51e2fb5d708aa6ab\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"a61f92886803a113\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"d0743c34ea34c1b7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"8ff2412c57032cd5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"ec4d89f9bec48ac0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"3f0165db51b99fd7\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"f21e0050e7275e25\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"90b9844175cda5d9\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"bc9493ad1aa748bc\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"0644649a2eaa98cb\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"4a840252da38d555\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"7eb7d6ad2bd19356\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"2a51b9c3a46944ac\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"53bf59701547b7b9\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"0b9b73c3c7ce10d0\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"da75e13270d452f7\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"6c81afd42c0d4834\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"c41038c2f494fc47\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"428128efd0dd3f69\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"5e8708ebf75d6687\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"bcaa6ecb907fa288\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"094acbae6ed86064\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"8c03d7f938359969\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"6002553dccc0cac7\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"9aa9ae67ef58470c\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"9644eb98974c21c1\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"f476b57d501ee8aa\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"44174dce4f6a13c2\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"a426163a4d594572\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"d54ceb88f3ab0cf2\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"c91c91959e81f677\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"c536c1b49d7f1749\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"fcd91fdd56ec57d6\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"82b1e4720400b383\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"142705485568643d\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"45427ce3ff516521\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"08ef6f5cb3e27888\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"11190e8a8acfee03\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"5c87529a39cf93b6\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"ca9b4ceba2093ab4\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"dfefa62a2fd36c10\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"b91f7343d074ff93\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"4f8dc1c5ce1c7d99\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"3d4b3798029cda8c\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"055bf8a43ceee3fb\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"51625e10ea2cc9e7\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"a1c90f071a95475d\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"1609adf97ad8913d\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"5e9d1cbf76171ee5\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"ad1b6a9fc4af0efe\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"999a4b22ae16c83b\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"141381f78e0cf844\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"d347dc209ca70065\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"060fabce1298ca6e\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"dd07136da6dbe4a7\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"26a6a9c873cca38d\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"13ecbc3d1004e2d2\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"b33344fbabf6a60f\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"5001bc9418fa8aca\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"16b11b491a872c09\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"1fcdde65744f79aa\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"3f19e99dd030d5c2\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"d19e9bc9e6ebce2d\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"662e70fd2125afc2\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"64482eae932d6e7c\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"1ea49528b7797f37\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"3e98336ca547e610\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"ac0b6736adb6b594\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"328cfeaab4a4e8cb\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"a9e4b68bcf7c7db7\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"c930e8dd45305607\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"7d0dbc2278cc02e8\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"59464a21b8fe2b9a\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"69976f536b57561f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"239aed4ca46a71ef\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"872406889eddb9ea\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"01e01ef00cec9317\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"d8114f859ddca6e3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"871a91bf098ee41d\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"4ef0832d30eeec84\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"aeb796f72516a087\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"86971b46ff036bab\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"fd9ebab55f6a1ec7\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"121a8bf5d9089879\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"d12e9ab0c4ab0d0d\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"5d4e340e6b5b4172\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"b85ff666564a68ff\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"388fa0f82df58f5b\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"96b31e624ba6f395\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"12a6938a1248c8fb\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"de52f02d40ea6948\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"028c2424abfa268e\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"ed2198282d8f1266\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"c3296a8ccf67b90e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"9345f9125bd6587e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"21a5892ca97b3490\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"cd0f07349e0854d9\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"395249bec5eeb27e\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"a2ef304b8f4ac0d0\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"6242d574095f8522\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"d2c64f2b5e87c2b0\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"fe01f209e0db2eab\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"99a4ea459650f1b3\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"d7812241f2eb9df0\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"f6a5a94604991dc9\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"36a9420d8b385b36\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"a02706f8306acdc7\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"749c3040c4b65165\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"3cbe2f0dc7b1fa02\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"661a04f531937f99\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"94b476a5b5265a02\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"d159cd88c5d216b9\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"db7105526e02ad13\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"bd2bb4370e254c19\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"cdb53dd249c09d67\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"04875c611ef1bc46\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"bf440847fb62abe8\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"fa51cf924e39f8c3\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"b62bf171e3554e7d\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"46f0ad5bc05b227c\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"0ab53cf80a4c34e0\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"f85d8c076d2f5f98\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"4e95305b7f4ac108\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"76818f5cbc7f2ebb\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"3fc5799fb0287ded\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"4046fbefa600a7ae\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"a69becf16b5d3f45\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"497848259811e279\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"a550b5e0f3b18685\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"5a84efba47b152d4\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"f9bb5c6e4daecce4\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"f55791c2edceeb68\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"acf02dccf2d8dd6b\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"85719c4e02589604\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"861d45f1d7ea8877\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"1afa4441a6cbf84d\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"75635191548dbf60\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"9dcd32d9a793c1ac\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"f9a3900ed7247f11\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"33ac9b84cc272f6f\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"c3702b64a73d583c\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"a3060fdb7c5f1b9d\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"05f40fd48b76cec5\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"c391a479b2ed2bec\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"1c3f0cd225c51c2a\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"6e5fc2979a6afede\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"d1c5153d995836f8\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"e18b7fa740f85747\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"33a43ae4aca02cf6\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"777ca77602d7eca7\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"34de31d51f6f0248\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"ea5c72d7bfdad288\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"3471427d676d93ee\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"cc4cf29f32e321b3\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"766f33eeb3b0b68f\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"1765a2197e4ad495\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"e8856d6e891bd004\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"805afc6a9460c70e\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"1d02c3181cf59fc2\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"de81fec7b826f46c\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"5baa1dc704876531\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"3cb76b48c35cdb87\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"7f906f100f4201a7\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"f38456147696fe88\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"4d77dc6e3c948546\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"36c6ffd4b8f0fd65\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"4826839e496fbdc3\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"a930003c61efb4dc\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"accb14b18baf9d3a\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"1a42c9824ca780d8\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"3c3610663e86db3b\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"aa8440da80dee531\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"d504329934f1e792\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"ca13515898205deb\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"f3e687150c846711\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"995d6667e901703d\",\"/knowledge-medium/src/plugins/geo/index.js\":\"96b23365556d08a6\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"bd787a2050ad6ed4\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"d8710fe377033001\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"2e91cc1123241c21\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"33ea7d05ff6b1431\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"ecaa64d483bbaadf\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"4d2f93471c5d65eb\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"50fbc8a906055cd2\",\"/knowledge-medium/src/plugins/geo/query.js\":\"efbf08814227561d\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"8640f128a69fa17d\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"604405b5bbd72ed9\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"7210aad469a2f6ee\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"cd9a0f516f2f83b4\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"5b24bd1c5ef1231b\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"aef4f04b17f20ffc\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"6e5bf82f12490288\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"cfa29d43dfba1666\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"43a29596a0422edf\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"57fd02748ec2203c\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"76e455ba9fc2e31d\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"7f0dea9820413b72\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"2b264bff0641db00\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"738096c47a0c7e89\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"85222c21759e1b92\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"35b466ced053029a\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"d6ab932f1038d642\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"13d303b71f078c32\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"5abf1b788bb8cd51\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"878959ad9cb8bc45\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"f4040a95f00d0037\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"af28832d303f2e01\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"d6660efc1d882ee0\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"3665fc0c7489bbc2\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"3877e62ad1c40193\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"8cb077ed56527ad7\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"906e83c83c8d69e5\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"ae586abc74088f5a\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"3ea6214306d5a466\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"55bba0fd219e47c7\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"e225f2818cfdfcdc\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"1ca61921323f144c\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"5007d0ede7a52e08\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e0f8e697ab157a58\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"9575a74d1b8f292f\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"ca7c93a8e3c3577c\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"661797b0aa0e83a0\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"0d3e225f62bc7b00\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"99699d38913207a5\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"32f8779188f927ca\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"037566dc86e1120d\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"50eb16e54123a7c8\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"078881537bc7c512\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"02b56605e7dbc3c7\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"3f94f141eef0ceaa\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"baa10764a252f67a\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"466bbd2c3b35abd4\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"64776bbdc9c56a56\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"5853464337c5d39f\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"e1f8864cd835087c\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"a65ccdc9928ee8d6\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"837fd390d9be2723\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"356adf138aace047\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"2f0b16cbde012814\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"a0d649c2dc043791\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"4e1d1e9f97454a87\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"76e85174c63878b5\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"2d9e7903aa882ff6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"56e4d0f50f112c03\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"7385a7383b0419f0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"48c851e5945ab70c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"de759e685bb81f74\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"31c72f174d9176b3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"5350784d757c8c82\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b7434fe7178dde45\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"b7a470dde36c8900\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"9b7a5fe2adf3567a\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"57738f33119b52d8\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"8ae8bff1604c0970\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"191df07ac4820676\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"57e3e37d887e3b8e\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"60c9f0f5d1d17b90\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"f171f62e690258ab\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"cce90536a88210f2\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"4ce2203e5b545236\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"cdadef8700fe8bee\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"a23165cb139757dc\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"fceba2673cfebe79\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"cb4e4f49f2f64b6b\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"ec7e5b393de70879\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"99dec9df415a8f8f\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"801b5c7afaff8a57\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"8610be4eeaa72346\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"0c3ba9b5052122a2\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"be0325ebb88d566d\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"1fd15376ec515e45\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"4d4540c2e52ff943\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"15e5b13e6cb0413f\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"5b1d8f66541066f1\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"5d1c0598cc1f9b4f\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"cfa965227c1f0a7a\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"66f56a70371ab961\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"4fca0d2f26618bb3\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"81bebb3bec215459\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"e88c894327a5e072\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"30b76526d1eb7a51\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"987465c608fbd4a2\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"7bcf84507f7c8af8\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"de3fda30093f662b\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"87b0dd5f3899db59\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"0992fe953c984324\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"b6399e72cff1dd55\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"6125197ef5a094ee\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"b67a915bce16b00a\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"61b4662140cab609\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"d9cd35087ee6abab\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"c5fe19c004b04e54\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"8bc57fd13151715d\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"2017d43622fdd82b\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"cd588314a7078d7a\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"77fede7a7f91e2ab\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"4d6173b3cf13406d\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"e8ff061ce2ea232d\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"e1d827c1c44cfec9\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"bfd76ea06fd577dd\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"45ac95a056b57e03\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"b1f8df819ced2c39\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"c1092c0e48b31189\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"f66204e21d8db0f6\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"4220a3dc6d2c7ebb\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"92e2342b675c817a\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"4555508908a6170d\",\"/knowledge-medium/src/plugins/recents/index.js\":\"6c8b6bd4b3c1c7e3\",\"/knowledge-medium/src/plugins/recents/target.js\":\"2bd0b7a860642f37\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"3e8f706be395a6a0\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"f0ab224fa463f761\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"329d65bac465a633\",\"/knowledge-medium/src/plugins/references/index.js\":\"f1139e80e94d9573\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"ef71d22199b2c22a\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"2e5ff5575984926a\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"f0284f00879299ec\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"0eb59590001c7493\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"091f7401b830846f\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"e1dc95645a21dae3\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"066a30db529e461b\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"ff0e8d8c80fdec14\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"680ecbd88206cbe3\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"7c6b34d219833620\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"b0fa1d7b78ff6788\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"8f10c18dfbff2c33\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"4670d70699fdc7d6\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"512894b91f8cda4f\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"45e05ee6f0e113ed\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"36be124c58f8e5d9\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"0aa515c7183394d0\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"eae0b87ee6b11813\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"6abf140f5797a51d\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"192988391ed48f74\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"9aab0d732bbc4177\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d16ebf92ff469db9\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"cb4b0e0f58373c3e\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"c4a6bfe125e99077\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"773d16a5d44d59c2\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"7e0c4df48cb2321b\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"d84597beec2b31b5\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"fc7dd39692d18a8c\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"d38b2d71c7db4ea9\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"ca8f317cbbcc4d79\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"7b5b0476dcf4a651\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"c64c13455a3c43f6\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"bbaafaab2979e035\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"fc90389b27b73f35\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"4164f9fc40de28f1\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"9ef4d9f0e7e90304\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"e306e77dd376ffab\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"dcbe6ba52c227dd1\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"648d43a6276df6c7\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"f9ab64c57e6e2e9b\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"8ee4e1c3fd0d335a\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"d9a5a997f0992a07\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"8204ad750fe64ee8\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"8d1030a050938dad\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"ea766ef3949200c7\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"eba7658153aff297\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"e81a34e5e0e1a9dd\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"e3abfa498770929a\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"98a81e87e31ac4e4\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"66e881923c8921a5\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"a9a77650afdb29de\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"f882f734ae4f2622\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"7bb43b1c00f64ccf\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"748cdbaf80862472\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"1ef35d1c41e1ecba\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"2f83c9f4efcdd955\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"75ead683d163127c\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"03f21268a0492fcc\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"07b0e5e83c8ae36f\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"3ce3d8f339de113f\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"0370b83e2a302439\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"20e418e86f2c5655\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"00abf76aa3b584c6\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"087a50b8aa9a621c\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"add7f04350797a01\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"83fd00f4895db195\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"d1419ae0e7c5d6f3\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"c7e4ba71adc4e859\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"6a6773d71553d79b\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"31ba43acdc27fa5e\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"212ff152064de0e7\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"f2d5b1a2995d5f01\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"68f86b15c1253a6e\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d9bf615b29eb8e32\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"fd20b1dd1accb016\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"08c33faa3c1c3a70\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"9d1f873791e99142\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"113fb2c65f8863e9\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"ac819a871f7ffca0\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"473670ed78132d74\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"cde21e34625d3034\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"07a2572b47c5bbf1\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"65ce9301f0118116\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"73ce49aa98611582\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"8694d6903cf53624\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"c15e79956a16bacd\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"5c22781c8315f02b\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"9466a0888fc3106b\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"962d6e7aee638640\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"7980141ad5386a84\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"4dcb75e3eb7ffbc0\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"3255167c677ad1f4\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"456edd82e0fb1fd8\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"de45c0514cb48e09\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"1e0ebec258268f6a\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"7eba175a78712098\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"0ca6d4b589bfe505\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"0af0bb8fc1ccc03d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"a642fc3343976ba1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"13c3ba39396d6841\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"3748dbd4fc1b2055\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"b63d0faf94d5bc2d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"a88f4b98da826302\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"a5179158f074c6be\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"5b5dfe819ebdfb0d\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"48b5fbf45d320543\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"418a0697a06df916\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"5eac16083b1a52da\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"50e0623483a2d79a\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"38d41c853ab758a1\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"f7f833d4a5c4fb16\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"13d9506e72d89011\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"76a1004a75c89d8f\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"c4fb35e90a8499ff\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"bd8d3c3a12b0a2c7\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"9dcad85025dcd512\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"6c5bfe96bdd38dda\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"8d1060ddfa95a250\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"e82a241d8846d7f0\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"37bddc5137ce317b\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"c9ac1639f88ccbb4\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"ca26b204f9ca3c4d\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"43bbf53ce06f43e8\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"db3dbd15323a4be0\",\"/knowledge-medium/src/plugins/tables/index.js\":\"ac5aee9b28f0fa12\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"d2f4c3c8ae34bfe7\",\"/knowledge-medium/src/plugins/tables/model.js\":\"91e6e29dba57e249\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"5e4fba9280fdf6c3\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"62e9e2650ed53100\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"d03e855d5253f6c1\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"560fca84da0da7a8\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"2261cfea0e9ca687\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"640ffd98dbf3d8e7\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"4d1e5f44ba0b91db\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"d1f26c736b2478ed\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"79223b7f22bfb248\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"e79fe4ab8ee325ca\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"588b0004e8d60008\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"2ad937fb91a7d084\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"e61c5718d7b28368\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"5aea36f8164c5b1b\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"b007b66bd1f10141\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"5ac3b8735520fd12\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"173132b95b853d2a\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"e6b605bbe9e4c2c2\",\"/knowledge-medium/src/plugins/todo/index.js\":\"8b4088179790e2b4\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"2b846e6ae5e64194\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"e92c7313981f8ed5\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"7a8131185f23868b\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"ce3e346927d6d623\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"2a54407bd80748a5\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"9d04787bbca94e60\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"0fc05aef8a2deb66\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"ae2019da18973193\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"6e64b49068eb178c\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"d0cdd395a60a295f\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"903ae434a218ba91\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"70791977cfe92046\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"cd82d2c5ba95b4e8\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"6ffe180121a7471d\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"fd1a8138493c7e2e\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"d7980bdf95dc58f8\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"d6a7da69c75e16c6\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"5ec6a38cfb820be7\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"6c3ee3e332548d0d\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"8d34d70605070828\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"2bfc3b1b4e11bc80\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"4fbfca8fa1384b15\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"4380890909a7fcc1\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"48b196c8d9688d4c\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"05ad321ff1f50f51\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"a5f23320311f9066\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"1d43c813d72ab331\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"327a16b3898c461e\",\"/knowledge-medium/src/registerServiceWorker.js\":\"f9a178e6a6952bcb\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"a82058cf9a7e77f4\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"a20ce26e2e9d0225\",\"/knowledge-medium/src/services/authStorage.js\":\"2b5f6982ca642827\",\"/knowledge-medium/src/services/powersync.js\":\"f089d1e5d29ade9f\",\"/knowledge-medium/src/services/supabase.js\":\"882e4200f27c4086\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"e7d4d80310cba4ef\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"3353204402ac3f20\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"19b04bf7ca901475\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"d19586ff5e05ea7d\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"fe913cfd6a3f267b\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"51763818d4725598\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"a5bcf28bd5ff13f4\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"96da6ab544892ca4\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"6f5b93cd69836dd1\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"dc84820d5845d2a8\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"301f33fd3da55359\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"fb228cbaf1e21fa8\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"fbc3c3eda28bba7f\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"97e67535317db93d\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"806acbf3414f8096\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"af22c4b5a3af8d92\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"a836d86f54c1a190\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"b676619a990b8f4b\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"a31d1e469322e817\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"d9b251cba75ec511\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"3cfe6b6c2504d3f9\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"5caf15fb12d3ea70\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"bd25a748c06f4911\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"2bfbcc65f094bd96\",\"/knowledge-medium/src/shortcuts/types.js\":\"53ee8d158e4857d8\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"c164bf961fc20279\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"da6589e7d68e5c60\",\"/knowledge-medium/src/shortcuts/utils.js\":\"d640a94ff26fc3f1\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"c24dfd49a43f0c5e\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"ee2271ebebf8ff32\",\"/knowledge-medium/src/sync/byteTransform.js\":\"8ff78b1519fe76d2\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"0ea4be641043646b\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"3b00c5a66c06fd8b\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"727a1280e5460173\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"780521cad17d8989\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"37a79f3a9388aed7\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"eaae703f35ff00f3\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"7f87f4ac3115dcb7\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"e582b1546860309e\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"205f538ded25c94b\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"50bac08533021cb6\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"87fbf878ea4f91d7\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"8199c91e4ebc76fd\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"9788ca5f4467c79b\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"37960bdd8d696164\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"0a4309e8f8b2d675\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"70b0a99255d646fe\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"a7b0fa4b15bc4dc1\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"4c6808a132de44b2\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"1b514a1175a33d0a\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"5db7af6084b69ec8\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"d283cfd18c314eda\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"584ef700ad1ce423\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"cf906f28b3a1bb9e\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"c479d5601b6d1548\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"70016bf56b81937a\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"146075dd96ba8fa3\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"501c9f220284dae5\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"2363d7b208853cec\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"1c06e778f170cd3a\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"fcb411da7168c63c\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"0625f7d1b3618844\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"5c544df34c95b4a3\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"94a81dc684280fc8\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"ce4754e31f3b3728\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"1f4be0e6103c93be\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"dc8a9d95b1d53179\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"d3a1164549d710ec\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"912b45d135d6fc27\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"67e0bbc9f5eff1d1\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"7860deefb72ba017\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"87a41818f73960a1\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"296c16b9dc3786e8\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"999535191dbbd1cf\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"38d3e98edcf1a80a\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"82613103a656ef0b\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"77e117b9930816f4\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"5ef3379731a14f15\",\"/knowledge-medium/src/sync/transform.js\":\"a7158d9ff0c1d83c\",\"/knowledge-medium/src/themeBootDefaults.js\":\"be8578d2c8d01112\",\"/knowledge-medium/src/types.js\":\"2705cc235e85f7b5\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"a574a23a9b96f223\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"2f4875dc812be9e3\",\"/knowledge-medium/src/utils/array.js\":\"1907fd3bdd4912fe\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"918dac813a1a9429\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"29bf997fc0daea83\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"aff17eba13f06c67\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"b49f2a293ced4726\",\"/knowledge-medium/src/utils/callbackSet.js\":\"4ee26f8c62ef7db2\",\"/knowledge-medium/src/utils/clientId.js\":\"16a2dec25bb887cb\",\"/knowledge-medium/src/utils/codemirror.js\":\"f39bd6eebe85ffa0\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"d8c13fbb7be69ac9\",\"/knowledge-medium/src/utils/copy.js\":\"ce64a3c6e2d97e6c\",\"/knowledge-medium/src/utils/dailyPage.js\":\"9b6917e5c3364619\",\"/knowledge-medium/src/utils/dbForensics.js\":\"b0e25604a53577f9\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"f2b33f41b6b1b87d\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"a5d376fa0254fbac\",\"/knowledge-medium/src/utils/dialogs.js\":\"0bbae73c0050f9f3\",\"/knowledge-medium/src/utils/dom.js\":\"4bbd9dd98844969c\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"9e42582dcc7507df\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"078d5c987b90384f\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"23d2f8043eef0380\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"f3e1216582b7054b\",\"/knowledge-medium/src/utils/flipSlide.js\":\"0f803659a2a9bbdb\",\"/knowledge-medium/src/utils/fnv1a.js\":\"31a5213aeb1bd453\",\"/knowledge-medium/src/utils/formatBytes.js\":\"3fac61ef595d48c8\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"85574803908d9b3d\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"0b25da84168c57ba\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"85dfe503b7f24734\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"a34fda4030049321\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"b16e9653cfdedcf4\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"d4cea4b8fb54c240\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"3225f84dcb285f08\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"231b926d47aac256\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"5ad5772943ed083c\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"b4409a3fa746bec1\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"5f9ff793ad563075\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"826ccceb58d4d766\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"64db87fce55ffadb\",\"/knowledge-medium/src/utils/markdownParser.js\":\"1f7f46b89addaaef\",\"/knowledge-medium/src/utils/memoize.js\":\"524355c3d67756aa\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"3cf04b37e8bd95b0\",\"/knowledge-medium/src/utils/nameList.js\":\"8574b165c4835fa9\",\"/knowledge-medium/src/utils/navigation.js\":\"c7884f0464055884\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"da99b1422f4b5d65\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"2ab74c9a6e7f9ae6\",\"/knowledge-medium/src/utils/panelClearance.js\":\"41f28fea2227790f\",\"/knowledge-medium/src/utils/panelHistory.js\":\"a226671cd0835128\",\"/knowledge-medium/src/utils/panelLanes.js\":\"854dabb3ec2d66ce\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"e631082eba6559db\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"7538f93177ddb4db\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"0b386904a2b1c9e2\",\"/knowledge-medium/src/utils/platform.js\":\"3dbeaf50b736d734\",\"/knowledge-medium/src/utils/pluralize.js\":\"e63bf4aebba0a69e\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"d68da6689c8e8e77\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"e085e36b891d253c\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"794e1e7ebb12039c\",\"/knowledge-medium/src/utils/react.js\":\"5542e03ae08e86f1\",\"/knowledge-medium/src/utils/relativeDate.js\":\"b3c5f67b9452d281\",\"/knowledge-medium/src/utils/relativeTime.js\":\"8ad688a49f1ecaee\",\"/knowledge-medium/src/utils/renderScope.js\":\"4d9064bdbc9e2e94\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"b5fd8866058c1e93\",\"/knowledge-medium/src/utils/routing.js\":\"c6281244ca8946af\",\"/knowledge-medium/src/utils/safeMode.js\":\"b74c46f871c6443d\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"3c3fbf6fb65a0df5\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"c20a812537154705\",\"/knowledge-medium/src/utils/selection.js\":\"ab56a9c7b0f2934d\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"101d8b9919ab0971\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"cf4ced2ad44824d4\",\"/knowledge-medium/src/utils/state.js\":\"308082663caee29c\",\"/knowledge-medium/src/utils/string.js\":\"cf3886ab51c12de4\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"5b62b5260f63d858\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"a6e75cc64c4c21dc\",\"/knowledge-medium/src/utils/toast.js\":\"02fa34d19dc36fbb\",\"/knowledge-medium/src/utils/toggleStore.js\":\"1c2e4cfe017ca9c9\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"6f55c28f115b0768\",\"/knowledge-medium/src/utils/userActivity.js\":\"aee34d119180b695\",\"/knowledge-medium/src/utils/viewTransition.js\":\"2d7685a762e144b9\",\"/knowledge-medium/src/utils/viewport.js\":\"21d1674df984b40f\",\"/knowledge-medium/src/utils/webLock.js\":\"f526782c4a8eb127\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"33af3606d5bbaeb4\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"272eeac8b6b74a47\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"55ef528b7f38fb2a\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"2ea43122f57dd48f\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"fcdb24b4f92372b0\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"5291fe8e49b453e3\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"3d3b9a8b0569a488\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"aee45809a6bd936e\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"cd7c7761f75e505c\",\"/knowledge-medium/src/vendor/react-dom.js\":\"bc2623270a578a16\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"f95930e665ca9c5b\",\"/knowledge-medium/src/vendor/react.js\":\"667d3f15f843e3c3\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

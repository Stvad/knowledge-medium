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
		buildId: "e515442347bd-168e82ce",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"471b05453b57b815\",\"/knowledge-medium/index.html\":\"471b05453b57b815\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-DO3axfav.js\":\"b02bcb158d378e4a\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"b03fef4d6b235c6e\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-M0RVyVtI.js\":\"d2c9ff0bcc77cb93\",\"/knowledge-medium/chunks/FacadeVFS-Uaft7IA-.js\":\"0227d5d918a94321\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DAa3U2h2.js\":\"04fd94ba6ada4032\",\"/knowledge-medium/chunks/MemoryVFS-dnF0T1Ju.js\":\"bc5353dc5255ca2c\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CgSbdrYw.js\":\"f4a80f645b1e4f4a\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-B0KgRZ4q.js\":\"4369ddc887bdefe3\",\"/knowledge-medium/chunks/Preview-YMO-DpLt.js\":\"fbd37e5c8e57760c\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BVuNGW0y.js\":\"48c1527a95af2d6a\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-CnXXMwhf.js\":\"15956dc4dc36f880\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-CAiuWjax.js\":\"9cec1d0a0fe33b58\",\"/knowledge-medium/chunks/freezeExtensionImports-CCRqTOEx.js\":\"db965eca4364f222\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BFVvgNhc.js\":\"f1baf995e5c32276\",\"/knowledge-medium/chunks/react-CoaXMeAX.js\":\"eaf047a48493117a\",\"/knowledge-medium/chunks/react-D6Sysyuw.js\":\"0141fbf4bc3f4624\",\"/knowledge-medium/chunks/react-DI409OFM.js\":\"e8707d39e498d434\",\"/knowledge-medium/chunks/react-DaG4MTZD.js\":\"8e11b633383cc76c\",\"/knowledge-medium/chunks/react-DhvXBF9e.js\":\"f2ac87bf0efe19f0\",\"/knowledge-medium/chunks/react-K96Z0vKi.js\":\"fe899ea9ef1d9048\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DEA287Qj.js\":\"c94920d3db9980f4\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BujfQWu5.js\":\"99025e876a8de4af\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DF4J-N6x.js\":\"6940eb080bd3753f\",\"/knowledge-medium/chunks/react-o_u2Zqir.js\":\"ed898713ab6e71e9\",\"/knowledge-medium/chunks/server.browser-DJDI63x4.js\":\"cd41a5c30458ec61\",\"/knowledge-medium/chunks/textarea-B_cp6QBF.js\":\"e1ef6bd069a9242b\",\"/knowledge-medium/chunks/ui-DdtP3iX2.js\":\"306e113a443fd9cd\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"447ec8de1c2c2db5\",\"/knowledge-medium/src/appUpdate.js\":\"34506d3aefcbe7f1\",\"/knowledge-medium/src/appVersion.js\":\"db5d46f7f1dedc20\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"d2a2a502edf2e9dc\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"f62fadd637d8d178\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"a7e6a391a1cdaf57\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"3e59ba983b3338ea\",\"/knowledge-medium/src/components/BlockComponent.js\":\"fc0b12a66ca2716f\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"b56ee7d0631b85df\",\"/knowledge-medium/src/components/BlockEditor.js\":\"5e25e86cc7075435\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"94c6b6f7280a6c99\",\"/knowledge-medium/src/components/BlockProperties.js\":\"a4e621ca11340214\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"8bd44d61fcd4bed3\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"cb44b3db36febbab\",\"/knowledge-medium/src/components/DividerHandle.js\":\"a4587d8c1d54e289\",\"/knowledge-medium/src/components/DraftEditor.js\":\"56b22713cdb561b0\",\"/knowledge-medium/src/components/GutterPill.js\":\"026e7fd24c50627a\",\"/knowledge-medium/src/components/Header.js\":\"4b1e67c62d8849b7\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"279b6ce9132767c9\",\"/knowledge-medium/src/components/Login.js\":\"5f22fc21383c3e34\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"ae951e4a6ced9671\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"5fab2a1b77a66b4e\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"e3397d9e5eb6cd85\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"c0957fab40f9c3ec\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"4cfc59896a3dab36\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"ec8e2f8c8675614a\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"cf53b54679c6a8b2\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"5aa66989a1e59bda\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"e700e2c435b76cb8\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"4f119b1665c7396c\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"b9fd527509c0b8ae\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"026f23da54bcf8d9\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"3f1594c3efcd56f6\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"f1e851cd6ea33506\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"0d43fce90f5452f4\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"fc06ec3706c7e6bf\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"cdbbfe2d26636ed1\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"6d7b66f11a072be2\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"c97d512b8e8914ba\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"66cf3648361e3e72\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"aab94192068d90af\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"811dc0c26aa8665a\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"9d2afbf0a331618c\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"c87348395646a0b0\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"a64b466a151cbdbe\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"09af6e95299d0258\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"09a2c50cf9bd5f5b\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"f097f09b915f1786\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"6bb4d0466929fcaf\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"d99e05cf4f2f7971\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"82834460d07d6436\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"b83145313e1b8bd0\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"9629f4fadd804cc5\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"e74bbf8e6b5222d0\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"0cfe3ff5d632ed26\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"63ccb85ba64c3e1e\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"04931393d0a8198a\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"29119b5e799a828e\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"ecfc29cb294b3452\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"b5a646d2ed610ac6\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"1b9fe96f349b2c7d\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"4e253e822778bd29\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"0c27f2f422ac86dc\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"eed31d7fa6475f5f\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"d54d299c7813c811\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"90bab1d4ba5551b6\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"1f448256ab9be63b\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"e0a4bb4cc84b7dad\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"edace0e6e7649878\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"764fd52f9eaf277f\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"a11abc1dddcbd9df\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"b8cbdd80949463b6\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"3542a7bc12454376\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"833ba75310f0816d\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"dfbeda67f3910698\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"147887e5c58cdb7e\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"c1bd43433ea9f33d\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"74f2d5e1f8a3c44c\",\"/knowledge-medium/src/components/ui/button.js\":\"602ecc91ed6e27f3\",\"/knowledge-medium/src/components/ui/card.js\":\"bc6969dd33c69c89\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"1f51c847708aaf97\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"51f5899d75fc5b81\",\"/knowledge-medium/src/components/ui/command.js\":\"ea0733a928cf1aa9\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"0d0b4152cc11d83c\",\"/knowledge-medium/src/components/ui/dialog.js\":\"4204a88287e53ab8\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"3d4222899b6b8d3d\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"5e3678febfe7439d\",\"/knowledge-medium/src/components/ui/index.js\":\"58c2e91162043d5c\",\"/knowledge-medium/src/components/ui/input.js\":\"25692d16cd11a162\",\"/knowledge-medium/src/components/ui/kbd.js\":\"86c70db8a8957259\",\"/knowledge-medium/src/components/ui/label.js\":\"3cad27f9467456e5\",\"/knowledge-medium/src/components/ui/textarea.js\":\"1c3c54d303f00853\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"88109062c00455eb\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"4bf87eb98759553c\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"b4617bdd062154bd\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"9145e24a40d0f098\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"c11627fe6b0dde7d\",\"/knowledge-medium/src/components/util/error.js\":\"382cf55cc9d54daa\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"6a2bc349b95e310d\",\"/knowledge-medium/src/components/util/suspense.js\":\"d3f732ed2bf7ed5d\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"174e8435d7a67ac8\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"d259660069473b3a\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"8a12b083c7cfc72c\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"cc5cf580aaef7529\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"bd13ecc50b2df2a5\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"e551df1776403e88\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"877699132da5e476\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"f9fdf703773f2e85\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"aa468b6a0300a502\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"9a946c7f9e9f95b4\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"85d081dd0b7fd258\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"91560fa744083d68\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"30cd744d9f820f4b\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"5c0030abec6a102a\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"e5a7548023393655\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"36b8dfbd92d11054\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"45f5e647d18bfc54\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"7c699231e8a94079\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"fa8b419daa48f18d\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"a65da1bd965b5034\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"5eb8d35af0df935b\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"ee493e1dc3c7fde3\",\"/knowledge-medium/src/context/block.js\":\"07366a0c774307ac\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"064b1868ddfaa579\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"66f2d506dcdb18e0\",\"/knowledge-medium/src/context/repo.js\":\"b5971d573d44ecbd\",\"/knowledge-medium/src/data/aliasClaim.js\":\"2be15441b9c2ffed\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"a36822cc02e4aa10\",\"/knowledge-medium/src/data/api/blockData.js\":\"041ea5e4afbf7bd1\",\"/knowledge-medium/src/data/api/blockType.js\":\"9ed77aab4b1c5c49\",\"/knowledge-medium/src/data/api/changeScope.js\":\"5180b7b29847fb40\",\"/knowledge-medium/src/data/api/codecs.js\":\"1a93c120975af640\",\"/knowledge-medium/src/data/api/derivedData.js\":\"e984dc7f08c17844\",\"/knowledge-medium/src/data/api/errors.js\":\"4532220cfba789ee\",\"/knowledge-medium/src/data/api/events.js\":\"c481e59c6ad61441\",\"/knowledge-medium/src/data/api/handle.js\":\"14b893b855a2fbec\",\"/knowledge-medium/src/data/api/index.js\":\"1f5f29759e2aa3f9\",\"/knowledge-medium/src/data/api/mutator.js\":\"a44636d097ff6bef\",\"/knowledge-medium/src/data/api/processor.js\":\"df3dcb5a7085ab03\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"15ae20e928abd700\",\"/knowledge-medium/src/data/api/query.js\":\"6d208f83cb64fbbd\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"7e05d70e576bf75e\",\"/knowledge-medium/src/data/api/schema.js\":\"14b893b855a2fbec\",\"/knowledge-medium/src/data/api/tx.js\":\"14b893b855a2fbec\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"db1c54c69a1dcd7c\",\"/knowledge-medium/src/data/api/user.js\":\"cda0abefaf70ab8e\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"e84f5f49d56b6423\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"dd45c81f9b5d0c04\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"cf035e0907e9577a\",\"/knowledge-medium/src/data/block.js\":\"59dbd5653b542f16\",\"/knowledge-medium/src/data/blockCache.js\":\"36a1ab99d8aff826\",\"/knowledge-medium/src/data/blockId.js\":\"771f1244bfe9ad48\",\"/knowledge-medium/src/data/blockLiveness.js\":\"8915415b0165484f\",\"/knowledge-medium/src/data/blockMerge.js\":\"92fdae74c9fc57e9\",\"/knowledge-medium/src/data/blockSchema.js\":\"ef399286390d1e87\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"bb7bc6e9d7aa0aeb\",\"/knowledge-medium/src/data/blockTypes.js\":\"9af5c8214646f313\",\"/knowledge-medium/src/data/childrenView.js\":\"e9f88e106caefcce\",\"/knowledge-medium/src/data/clientContext.js\":\"4890f11ea7162815\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"dbee5998c2b67efa\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"a869fe01fb47cb46\",\"/knowledge-medium/src/data/derivedIds.js\":\"bd06db119edee927\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"248d01c6650febda\",\"/knowledge-medium/src/data/facetBridge.js\":\"1d82dc36afa63bba\",\"/knowledge-medium/src/data/facets.js\":\"90335f9234deec3d\",\"/knowledge-medium/src/data/globalState.js\":\"c5700f4037b6679c\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"b827cec894dce285\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"d6e728f9918d9af7\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"4802c838e006f0e9\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"7c8e4330934c1034\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"8de9b9eb9e5540f2\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"85ff01e08900ed93\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"36ccd1da9a8a7e0f\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"499c22719035f429\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"99653e9ca7d139ae\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"abfa606f921ccb99\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"c5b08885bff24dc3\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"05f3bda818248a63\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"406b5ebf5c555387\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"cf7285e8bd552ff6\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"2803ada9e0481bc8\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"bf70d9e4ea5cf1f9\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"b701582058bc0a5f\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"0d4b0c03d0cc662e\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"521a153b33566900\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"e9172f62ba922a63\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"46cd21811226233b\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"ddf3799842a63623\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"62d9a25944cafa8a\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"41ec9ecb39f3b991\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"48aff9c217eadcb4\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"08a8822c55df241d\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"83f7bad62cf1836d\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"a43fbe5be69cb949\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"973fd972a1993715\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"25f0c04c614aa9d0\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"d45ad8e132ad6552\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"f7d9015f8045b94b\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"dd9023262118d8b0\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"1057b838369e51e7\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"40d0404f85fd0f11\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"5da79d982aeae410\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"3cbb473bd20f9103\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"8f6ed37319f6e562\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"923cdbf0513c621e\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"8f3ffa3cf58a89ea\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"b7ee06d2dddb4489\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"bb4679ece65f698e\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"5af7e0f78ad2a416\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"61a20a86ebd7df71\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"e79fa0e96915b79e\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"8368e670fe73488a\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"14f640e18df0c339\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"ff38a91168053220\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"911c33342b55e067\",\"/knowledge-medium/src/data/invalidation.js\":\"f76af71881419221\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"95cf1b000fecbac2\",\"/knowledge-medium/src/data/kernelPage.js\":\"e0e48978751b70e6\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"880577915c8060a2\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"75f3763ad0e0b551\",\"/knowledge-medium/src/data/localDbStorage.js\":\"faa15cdbdda124c5\",\"/knowledge-medium/src/data/localDbVfs.js\":\"a309cf1046cfaeac\",\"/knowledge-medium/src/data/localSchema.js\":\"d58332d1bf8bd346\",\"/knowledge-medium/src/data/maintenance.js\":\"b56c57c3a9452181\",\"/knowledge-medium/src/data/mergeProperties.js\":\"95dec552d513cab6\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"95dc1f3a3860d4f7\",\"/knowledge-medium/src/data/migrationsPage.js\":\"49a47e381a4562f8\",\"/knowledge-medium/src/data/mutators.js\":\"5d4dea14dff21755\",\"/knowledge-medium/src/data/orderKey.js\":\"8e6c814522f583e5\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"74e20e7a7ee61eb2\",\"/knowledge-medium/src/data/outlineSurface.js\":\"ca655b55c650164f\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"d52c78d2892b77e0\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"20eecc4f6abac31b\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"37a6da5c9c9ccc4f\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"0cfba055850a16da\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"342858eba9e73b19\",\"/knowledge-medium/src/data/properties.js\":\"44f034d10af90484\",\"/knowledge-medium/src/data/propertiesPage.js\":\"d50b5f95387d24d5\",\"/knowledge-medium/src/data/propertyChildren.js\":\"48458cca6a125c8e\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"baec7587594ea04e\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"c4b9bd909746b173\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"14652a31ed58ce42\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"314980fe4c43d5bf\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"98c95e622e801674\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"2df7860ea4e6a08b\",\"/knowledge-medium/src/data/propertySeeds.js\":\"3665002499883318\",\"/knowledge-medium/src/data/recentsPage.js\":\"be9cf0a539aa0c2c\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"d3f1bfaf7d811537\",\"/knowledge-medium/src/data/referenceBlock.js\":\"08036442f2a22036\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"f4851833a5333eec\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"a446fd7405eeb5b1\",\"/knowledge-medium/src/data/repo.js\":\"d58e43a34ae16eed\",\"/knowledge-medium/src/data/repoProvider.js\":\"90490a18b4e318ef\",\"/knowledge-medium/src/data/rowProperty.js\":\"8cd5129f6d94947f\",\"/knowledge-medium/src/data/searchFilter.js\":\"3c69002df860ad5f\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"880ec3a856d110d0\",\"/knowledge-medium/src/data/stateBlocks.js\":\"f995252128deb08e\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"922c9cc7c978cca6\",\"/knowledge-medium/src/data/structuralInsert.js\":\"51c6c60c2cfb79e2\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"60a5d6c3bca9f042\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"d5f3a1bf76e21f8b\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"2963339a152ec825\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"841653dce9e95519\",\"/knowledge-medium/src/data/targets.js\":\"5001145e966b0c9a\",\"/knowledge-medium/src/data/typeColors.js\":\"003755857af5f1a0\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"35ec4f31927a527c\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"99a9c89de6f974ac\",\"/knowledge-medium/src/data/typeExtraction.js\":\"a6a09cf6af904dac\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"929387de41c12f93\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"72a9b2166a85be91\",\"/knowledge-medium/src/data/typeSeeds.js\":\"edb9bab53bf52e3c\",\"/knowledge-medium/src/data/typeTagger.js\":\"5e740b99fd28bf41\",\"/knowledge-medium/src/data/typedRecords.js\":\"3031f568848f3317\",\"/knowledge-medium/src/data/typesPage.js\":\"eea92daeb7dbff5f\",\"/knowledge-medium/src/data/userPrefs.js\":\"19759e068a56cf1b\",\"/knowledge-medium/src/data/userSchemasService.js\":\"44b3753e93e070bd\",\"/knowledge-medium/src/data/userTypesService.js\":\"40ab19e731aeb3ed\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"3f4f7001b658d646\",\"/knowledge-medium/src/data/visibleChildren.js\":\"fc84fb5d571695db\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"58655932c18c04df\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"46fe3bb7be7a2e71\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"2a77bc503d0bf837\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"94b0d03b6f76e903\",\"/knowledge-medium/src/data/workspaces.js\":\"3e6bae79c9ef99b0\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"b87bce94c1a22110\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"63d53406b6f0659f\",\"/knowledge-medium/src/editor/atTrigger.js\":\"c99bc735cc36022a\",\"/knowledge-medium/src/editor/autocomplete.js\":\"7f6b47632bca107d\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"08d870b7daf47e19\",\"/knowledge-medium/src/editor/contentFlush.js\":\"b7c036722bbfb209\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"29daf80c0335ac27\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"cf284a27158db53d\",\"/knowledge-medium/src/editor/insertImage.js\":\"ea642d19538b22d9\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"885b2d883a5a644b\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"8865a362682ca831\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"ab584e01e9ffe2cf\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"3f064e1c752504f6\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"930f2acca6267d31\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"c2c020deb9346e23\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"82d38298e74d1c76\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"1417c40339c1ef2d\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"e28cbcc8dce37eb1\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"ce79bea5ca933a4c\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"3222b7aa82b06778\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"8fb28f47a36be6e4\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"dda8027f47248a4c\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"73f1a6dcd889f967\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"83c10c32fcd26b06\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"7715b7545ff6202c\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"7f93fbff650b68e0\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"71aedc1501954374\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"4d94d2e237832e25\",\"/knowledge-medium/src/extensions/core.js\":\"592bc2b020cce9aa\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"6b0adae78f4c3a2e\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"6927b49eab1d5c06\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"aad6059c5be61257\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"e517ac3955df2a88\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"311a2bce2b0acbcd\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"578c9f1068015870\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"bf4140ce038ff8cb\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"4e6349595c37207a\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"62f5b32578b6af53\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"9b6d2e97abdef884\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"eba5b43860ae2b7c\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"95c547f97ba78e2f\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"937b6b143a93e38a\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"cf91907347521435\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"e8c35d74131dc7ac\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"89a302e3d5152deb\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"40d95b6fae4bce76\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"634f0085295bbecd\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"1a70d322e4fde2bc\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"451c779a80c3ebf6\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"13151f451e9fe237\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"ae273ff1daef729a\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"c9dff4ca92e425ee\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"472410c022a9f95f\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"3450a53a63673469\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"908fc0f79299f8b7\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"9d6ecc62c40dc87a\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"a3b6e889b21171cd\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"1a4dd673abc04299\",\"/knowledge-medium/src/facets/facet.js\":\"8df1fcc1030dbb5e\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"c8b19a8eb429e403\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"231941b4bad0ad68\",\"/knowledge-medium/src/facets/togglable.js\":\"da0f49971313484a\",\"/knowledge-medium/src/facets/variantFacet.js\":\"5e2355de51a5021d\",\"/knowledge-medium/src/facets/verbFacet.js\":\"e2e8d7d7efe4ce0d\",\"/knowledge-medium/src/hooks/block.js\":\"c0f0997eee09ccc8\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"d7c8d6feb6aa6c7c\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"62e21e85e3c0368a\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"cc39c5e8af29ecb0\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"9f68fb15cf7083b1\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"b98461c04e456b86\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"48a88cd48d7a3881\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"5830bc5edc341b2e\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"9ec643a7d7451fa9\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"c4355286c0ad1bc0\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"383d759b4f1acc52\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"1708251ffac7dc3a\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"2a2735e1bbe3bffc\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"3ba9a17f57a82470\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"163b730d2fb4acf0\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"ef56c84f919b1ad2\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"a62945eef734820a\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"28a49b689ffa0c37\",\"/knowledge-medium/src/lib/utils.js\":\"c21c4d40c74fe2e1\",\"/knowledge-medium/src/main.js\":\"2c48af6483f4b5a7\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"da7a73495fdab142\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"37723642de401b83\",\"/knowledge-medium/src/markdown/context.js\":\"63cb663f6db7a1ea\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"eda15fb0e0eb2cbd\",\"/knowledge-medium/src/markdown/extensions.js\":\"9a171232b75822c9\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"fcae5c0db7b6ea0c\",\"/knowledge-medium/src/minimal-editor.js\":\"939991a1063d9b65\",\"/knowledge-medium/src/paste/armedCut.js\":\"95b4cea37436ac4e\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"e831b0e460768d48\",\"/knowledge-medium/src/paste/clipboard.js\":\"af0a0b1495216dc5\",\"/knowledge-medium/src/paste/decision.js\":\"649179b782db06a0\",\"/knowledge-medium/src/paste/operations.js\":\"fc4a0684f937746b\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"1d5613a0acd6ea47\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"9f23398e3f2b0c64\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"d91f6aa838603aa2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"e38a7ea0937b1ef8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"1b991fcae9254085\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"9c1d6903ee30af2b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"817b1cf866311042\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"e52e27fb51f14bb1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"b5153288c02bf80c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"922f70ebf8a6e366\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"4494381b7ea0072a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"e867594f2e903f30\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"55f8abe0dbc293b8\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"09fcdce435e6c275\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"ade4692fb9d80b1b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"7dcc65a9b0fbadb5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"ba6b3418e2056e25\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"68793a3f65210f8e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"4be505d416af78f9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"2d004632caee23e8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"7200635d2b72abb4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"976ad0892de95873\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"178c7ad7f39de329\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"7d32e927bc8b9cde\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"decb19d603543e8a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"0cccf3579d2e264e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"346c7e666b01b0a8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"e44251b78bff570b\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"f7079733290ff37c\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"923cbdcc7560e8af\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"84ffa5345b88a902\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"86e66af0ac06b2b1\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"35b2465ce70662c2\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"da5e36de4ba788da\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"4bc2c33536cd9e20\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"94031257f1bca137\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"da67b98bb7fd29c1\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"9f96ea034fb84e64\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"46dc51f88225fab3\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"7a695f0603ef63f0\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"032a28aa90230dac\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"43197d218bb58a49\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"441d49b5561ec1e0\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"476377ea4f9565f2\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"c1c5117a2230aa1f\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f5293ec5dd3084c5\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"1a4b67b6afa70651\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"07072478862feaec\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"8d22c0d4bd7c8f8a\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"c01ab055a8aea5e0\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"8fbdb189caeebb3d\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"a34eb51e118d5887\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"4da5f0c22b0c939a\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"f85c46d217d1dc25\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"746d946288ec9634\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"1149b6b288e29767\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"67c09c2e7e7041ac\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"307f9f9487c3e007\",\"/knowledge-medium/src/plugins/alias/index.js\":\"03299e0ec2fa43ed\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"ce49a5d01484cbd1\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"3638d8b748b7ed8b\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"12a71079200e7184\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"0b243d9f2ab91d65\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"5aa798b0f252d658\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"1c97972473567b88\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"9603c8044ac77507\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"ed6991ccb5b79a53\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"be79eea291039075\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"70d2558d57bc1f92\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"502639dca3b4120f\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"710a4b987ae5b456\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"c4a8800738370e42\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"343d73e35f836323\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"28985db5f59df2bb\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"d93dacaee846756b\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"2205d296ae5ab595\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"579acc1fcb26f1b1\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"32849f8ebe00f892\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"79a6495e528192a8\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"10c8d3c865ca6b80\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"0e87a9900f991012\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"a9131fad89c2454d\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"8f52f87ce960fd27\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"8e7212eea07811d7\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"b91745da275399ff\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"b27809d76457272d\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"7c207585b9282e0f\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"1123cd4e80497b92\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"cacd089adfb393de\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"ae2aaa0dece0c4e0\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"cdb1d9d73a141968\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"678f7930ece2112c\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"99beb4579a640389\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"9863531b20a44f17\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"7c3196896ffe6c72\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"bb1a98b5ba8c123c\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"9c42d1b4887f3cf9\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"491211c8eeacf065\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"6388579148214622\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"224c5640bd962c17\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"c4e1d7c38495792f\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"50bfe1c736a98f8a\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"f02c0247d2ebab73\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"c06f72ef00149bdb\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"edf4c757b24ef51e\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"3decc763876fde1b\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"aace08a624341abf\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"66f7437c970bb807\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"7ac4601e1709b857\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"11abd2e99e56ef86\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"9e58861d4708fffa\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"f88d2bfa060525f7\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"474e93b35a59b2ef\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"8c5c6bd03b8cad7c\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"0eb899839e383637\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"92063f1038cddaa4\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"d0ee13ba8f7bc1c6\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"7492287542088a0a\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"db108dc7891a659f\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"c6106a331e923988\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"7bb5823dca62e252\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"485bd7e5315c61c9\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"37259e64d7e67b41\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"e53c9772cc888508\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"b3c23e801d0522f7\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"432f7834e6770f2c\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"66ae2b34369cdb34\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"414232dcdb8a8637\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"52010961e4feb80c\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"8e785b5c4c019343\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"acad2e79a7303f8c\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"8ac2cc7249c947a2\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"913b11e348d424fa\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"b4d615ae85a0e57c\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"e016fd93bbe6946e\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"6caa14e338056054\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"11618b0e8098e1b0\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"754cfb716740c55b\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"7a463bdbfd18f727\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"606a24e40f4cb585\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"e3714dbb9eaf6c4d\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"4996d283ae6728f2\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"37a3d9cc095a06f5\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"cc21d10f55824dba\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"7ddb7ff3e2de431b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"17e88f91b769848a\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"38b99f57d3ac5cef\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"977b9f7db41e7201\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"2e3711d86b5d17f1\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"e0babcc19a3a2270\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"4eb95e512bc8049f\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"d94c56baa1bd46d1\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"0731c1c505690bd2\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"174d314e38421dc4\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"1ee6bf6f925a1be8\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"004b7ed6792bcad8\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"e2e39091765ffa92\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"8788204d77bf7cbd\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"3459385b786f1bbd\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"c98d06e8fc9459e5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"bca7e4cddfa556e6\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"f843f540cc1c24b8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"1de7cacd22a363ed\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"1e6858926be2f320\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"1ed90115bb521ff9\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"8ef0a97f7d01b0e5\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"175ec3ceaccc51ae\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"5785beb0d9ea0264\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"f352cb8bdcbf9fc7\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"136dec169c2cf5e7\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"2afbca50318172a5\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"ce0a1aab0411efff\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"d370ff6311408898\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"9d40987fe7b690de\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"e6ac985481c48ee9\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"50c97e8e887051d8\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"dcf1257456ecae23\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"2fd9a1d2ffa225f3\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"2f95b43f46d9bb34\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"e93d4feeeea41e0c\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"e0ba3ccea6de7419\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"22b8a63b9a2b25f6\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"e373e7b4f8b5450b\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"4f66469e151468ce\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"504444a6221744ef\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"e6fc71cafd6e5f2d\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"031d8eba6787f5b4\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"8fa42117ece4c7b0\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"ca682ba66b16efb2\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"7f2b98595a16e5d4\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"1136b555800a1046\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"e90061385d364464\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"81cf37d254fe32a0\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"67d0c4974cf95b64\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"6a8c06a8e296353b\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"54944fd84cf144a0\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"65e1c64972aa7fe1\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"0d25734fc78d0db5\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"78d219b06cc3a4ac\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"27e5d3d0bcc54bae\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"0a3df5d3c9303978\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"97f7cbd0fbae0703\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"683f631db8ab1749\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"465b2f00f685871e\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"fe2ffb56cc387c87\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"f7df050cfa79bfe2\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"a5a75b1777e30ff7\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"12e8c0b00b3fb6db\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"bfed505c4a4dc947\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"7339689b54cb75a7\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"26cbbc2f7b58f9ea\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"4772ef461dd1c92d\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"e74a36da79fa40bb\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"960dce88ffd28e72\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"4c15bf9a54102f0a\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"01cb605e09b2bf3d\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"479f424dc5b4bfb7\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"b5e2bc5daca3f52d\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"01e2456a4da3fdac\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"0478131d46910eeb\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"ad8283584c6541fc\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"2942a2d8b0e7c2b6\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"542bc3bc2d0f08ba\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"1c41467bf601e3d3\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"30336c83b18a4dd1\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"71641ddb5548f496\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"ac7f6828632405e2\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"8ed9e22364d05842\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"dc809c061475ce89\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"0fcf6c36c9cac23e\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"bec6bca1d2804976\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"c063344dca0f0ff4\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"b750a390cdaf821e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"ce32ddc647408fd7\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"159e2ce1de940530\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"0855f937b70b0f7c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"6ba818b1ac26a9b5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"bce12e0ee12930de\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"21afa16e6213128b\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"b5af8b0c1bf8305f\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"dd9c1c218053deed\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"bf915eb0e4f13f05\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"f5301685ba0b58c2\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"f9caf89daf6eaaba\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"aa38c114e0570537\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"94ace6a9f558b7e5\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"4b4b3efe1286006a\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"9967dee73e1af082\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"a47abd87fb0155b9\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"e0521d85133ec4a0\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"0d28bddeac7aa0df\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"80a2529c027603ac\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"9ccc82fce8d3cf50\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"af8d1f3c063306be\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"6b7ecd5bbab715f3\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"8bea33caa393f64d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"8fe91f8f480f264c\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"693cd80a26e125ae\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"2bca63884ec563bd\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"e6488efe1c4cd10a\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"94de251924ec8a9e\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"0db86254b84c4e04\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"613feb53b8dbc037\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"87c01ab0be625711\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"f949f7422d0efe66\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"acef07c2304b8df4\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"567ee9224b9fa366\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"fc9cd200e9382c4b\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"0487f25da66361fe\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"940ec813236aac52\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"2e7d41c96d3c4a39\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"172c437a4fe836bf\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"e185f88a912deae4\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"99c688595b93a011\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"e70a6066aa125a92\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"3a372406c6ab85fc\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"0a3f40c88731dc01\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"a181d4aab662f702\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"ae7e219c3727fd14\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"4aa14342aff770c0\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"b66d302b1659b053\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"fa756a93aadc8759\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"d28b0399e58bb183\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"1e1738e352b0f634\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"6c362a7d2acb7cf5\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"ca7f121bb7dc7cf2\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"c89313b00620d64c\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"0a00df9f4b658bbe\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"5b2f2af4f71ae4ca\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"57739e7606dbc831\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"8e1e47b661756142\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"f8d692fab2345cc1\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"45104499b24b5480\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"84a2774833d04303\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"64f6036d61df9243\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"da298f7801f60a24\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"e9c46cbdcf0be661\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"84229107c80ef927\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"8421e899f4b74e8c\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"676d0189c8e8f7ef\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"e5be69285f2c4eeb\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"e6a09a7792035104\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"1e17bfc91c1dec30\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"d59e28e3510ed1b7\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"290458f21b6b4308\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"5b4b52e27148882c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"8e5731f1e27d7213\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"d036040381a18add\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"d9c90dd496517407\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"212a3721e4e238f1\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"fe29259b3f1a9940\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"3f451103ed2fcb76\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"16366d7e85b84cf0\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"4d0a28eebde2b687\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"a6efb8ac393d92e8\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"524c5f277b6d8b9a\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"c939b19b16ae42de\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"0eb334d1107675fd\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"49ca389c998542f5\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"d48727d2dd0f3bbd\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"6db8fb2c97c4cbf1\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"b59b3c7a153cd242\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"9be8b13ded04aad0\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"e34ac2223cacf243\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"fd52ca8ce13c2477\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"eed00a7e2e074255\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"a1eb555ac5ab9a7a\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"9b642e7f4ab3baeb\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"deb8e98978504fec\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"1328be671008d7cc\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"e3ea11a9b1890c37\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"eeda6c5bea2a9dc6\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"2a2156bcd0a97b75\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"d7485cf6393e2569\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"407b3e903496b6b9\",\"/knowledge-medium/src/plugins/geo/index.js\":\"4cdc69377e829f1f\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"6ab7b0a85d78115c\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"5ce52247238a6b52\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"c22083dedfcfcab6\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"9b2f9c45cb0ae493\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"42d39d517b9a4293\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"be7074dd3d846e35\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"e18d888b22a4cc44\",\"/knowledge-medium/src/plugins/geo/query.js\":\"6b8bb809c1711720\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"8fa9eaba71f8c049\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"e1572f8e6cff9af8\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"50be1beeeb7f5da9\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"edbcca4d91e44e6e\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"f83012aead7aaf4c\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"f027979872f72ef2\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"f0ed4573b0cfcb82\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"0d298e92cd993ba3\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"e2946149cd51474f\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"1250bfd58e9600b4\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"113ce14939d827b1\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"816dc118ae374a28\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b1ca46c6711cc277\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"af9b4a1f353c035f\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"8ec4fe542c3e48f6\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"5306a6cd3b78b8a3\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"96713694a29e67af\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"e3e1b8dca409ccbf\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"d81121726cd7f57d\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"0e5765910baafb4f\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"ea16823827d5c77a\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"1b5fa514a2919951\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"944d803ce837cb71\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"9801801cd75ecbef\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"721857327295bc04\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"f768dff71784036e\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"644671c4b2c4ec0a\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"669f31dd097c8a00\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"5437e2c0b3874e2e\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"a543192fba4d2d60\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"44bda690224c940f\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"a6e2e4fe52670673\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"33df676d8001bf4b\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e627ade3f462714c\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"08d67300a8aecb99\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"a80ddea491f5b9f0\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"39663cc061e93c46\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"ab786f386c22956d\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"414cec7fc5ffdfd8\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"1ba7b74f9fe36221\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"c505646bc4f8b7ea\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"a1285cd23a12a6b1\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"92b18a0f9b676c55\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"6fb2a17f9abdd4a9\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"5bd4e3368cbf5306\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"89c01bfb22e5dbf2\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"6b6d3cae03a765cc\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"8006a94994920f21\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"8726c1b5a99c6071\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"1f28fac455acffac\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"08478e37749e349a\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"deaef7624e86bd0d\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"eac5a47c3bcbe1e7\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"7b3443a73442727c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"e0bbc6ddebd1e120\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"b44a09428a404128\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"9072ceb0d7150048\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"70c80f353ddcdd99\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"60e2159d6f2aa106\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"331a46921185b433\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"9b3ba138da4879d5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"f9a802be61f7f006\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"90209b025140d2a7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"8d5b0885e404d6a6\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"4e2f59bc80cbec49\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"1c6aae670c29a89c\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"7affd6421640f7ae\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"711f780f40a6ddb3\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"d25023448e528ac1\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"e91be331232358bd\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"d4e2effa384a5e50\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"68ef71910640d7d4\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"7c98e56f04afa6a3\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"0ee3424e4ada3eaf\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"81e7250341135f94\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"eb990a37873b54da\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"74427e829a0d8d80\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"5823479516c583f8\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"e1c54a7f3464174a\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"d051f79cb94ef9a0\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"872216dc2b9c4295\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"08acaee350b7cee2\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"c814232a68a080af\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"67cd903886c54710\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"b5a88088b6085791\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"a15364e9ba3c49f2\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"7d27768719732a5c\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"118e5bba6b712faa\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"86b85e8854a28ad1\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"7eb4b68b39855e23\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"e1d7e72298fc3dfb\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"7e66c7fff928ba1a\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"b24faf78c4c1049c\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"6253eef87b56f745\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"d97f96f45918fca9\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"646cb0c7646c78e1\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"945f765453eccfc5\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"5ec81f610484a0ba\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"eb0701e6de0a25de\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"760f9bf4bb46d979\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"eaccd022d3d8f9e6\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"b0dd151ec5f4a38a\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"4f120c8482a3f22a\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"f6a778a10683c709\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"ea9c8134bcb12009\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"d182c6100796638b\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"9b657e9cf077e96d\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"080e0ee571551769\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"93d255b66431d23f\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"190325b7cebc1253\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"1a2408085eb67e78\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"eed18c616e181ef7\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"d0daf6750d93e6d0\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"f5b64f1d74d7545b\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"d320e078daf95bdb\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"16a87d2f6656cf15\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"739f8aaecd17f008\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"d3c826b07b7db8c8\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"279da1f7cfab0f36\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"8ed7f311dcc9a699\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"5494a07ac39b25eb\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"1fac61cf81317162\",\"/knowledge-medium/src/plugins/recents/index.js\":\"b586480fea3ba27a\",\"/knowledge-medium/src/plugins/recents/target.js\":\"1121e75362e2f253\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"ec21e64b021faae8\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"519a08915795e02e\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"acc3180b5feb21ec\",\"/knowledge-medium/src/plugins/references/index.js\":\"eba29c3163d8c94d\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"0dc701db04fbe11f\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"e558fe6bb9e4e95c\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"58050b8f99b15b20\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"2d8e869085119fe3\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"aa15b150955909fb\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"3d39eb2a02a172b8\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"b64cc11f30ec513d\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"b692d852adf63294\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"11f0cafcf5f06449\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"7714d9aee4f01b04\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"d43a63c3db4bb92a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"bed6862182d077d6\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"870aff54ed09f76c\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"6c2caba7171e3090\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"7094443a751a247d\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"11f6372976d1e394\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"b2cca5a0e1cc68ec\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"f6bb4b26d652d082\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"d7ff685b63622b2e\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"fa7422d8cce58026\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"78c1ed37163069fc\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"12dacabba39fd1d6\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"8a01f9a07b52d746\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"1c9b906061145c71\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"a5e18e80ad389ef2\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"7379a50db478cbc6\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"f403e84188d5748a\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"3821fdc72af0d36c\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"c1c40c6ef810b2cf\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"d8ffeecb7be421fe\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"906bf8cc3de16368\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"6b14e11ab486a222\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"94ad19ec68712d41\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"29fc3a74bb774976\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"f4116c8fcaaa8ec2\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"5542d8187fcf1cfa\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"29e6ff40c437a608\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"35b3ff33788cafac\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"c9d79c375d6a0b94\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"6fe1ccdc93cd2aba\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"54c55369b8a7f7cb\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"844fbb27ca959bd9\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"a6d77cfb7d346641\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"166d67ab9f1d14e3\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"75e960bf059a737e\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"7f148ced1393d951\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"63d0dff3845aa32c\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"c1249104fd391aa3\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"8ff3566de5e92f7f\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"beaae14d0c3fa5e4\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"0372df8167e2d32c\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"6648660de6aa3ab5\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"9c52b6c0c96b41ce\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"5d37a6d4829acfb6\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"e963f4467751de63\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"ed6dcaaac454b6ce\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"0d537f71a07ed7d8\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"a8445cb87487da78\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"d300d4a46897500b\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"33b40d30e8900620\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"a4d4d8f981beae48\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"2926b4055b947d62\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"32e2ad760d50deaf\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"c86e7ebe0ec6993b\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"ba2d04086ef0c76d\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"4ca95dfc3826d8da\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"eeb629bb1a6c6a7c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"25a7961bc94789f0\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"a902b213da21eed9\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"2ec2811725b858da\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"652684dd28cc07bf\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"444e9178d33ac2ad\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"afbe08b4371b3c5a\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"e2d3cce103a8ab9a\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"c430c0ab39b5d202\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"86721e25c947fa2f\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"670fcfd0f25a3674\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"765e0940fb97930f\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"b295ea9c816bde02\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"506b0951a13b2f2c\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"e74bd122a4f24d77\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"cb35a20315649341\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"14d8977fa95a8e61\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"87eca526ed62fd6a\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"165dbe362dfcdf54\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"eaecd4bd32e3e222\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"cbb91d51186f57c7\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"6612e05d568cb019\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"5b29874a16efcb6f\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"b528c1c360b62cfa\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"aed83aab2dac25ba\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"15f85481095f5ac8\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"f071a773ca1abacb\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"83631964d1187f17\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"f8e3b43c27b048a7\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"8a72823708854c8a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"1b43dd9b85e842a9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"8ba7d2aa3fda8cec\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"7ba00b2359fdfcc1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"03b3f4c7ce977a20\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"7c7b44c98ba39437\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"b12c65509585830a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"e49a23de5436e305\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"bef7b1886618725f\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"2c7c15de33df7037\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"c973a3b69c7e4652\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"dd3ce2823b932528\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"5a37749f3fdb5391\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"9bcafb6080a761ac\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"add9e6ab07d60672\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"f9ec9aa766c386cb\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"0842766d4f61c2f5\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"4c86facc804207ff\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"a627731943771b43\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"1c156af3688680b2\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"54587fb3463ec2c7\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"49cf45f24d250df9\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"008e5f58e7f23b89\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"5d5277f991b8ed77\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"c4dcba72a0e531f0\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"92bcbc2d239029d9\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"3c4b4f9b2fb74f09\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"6a879dd3a8b51ead\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"a8b8bb195a7ea86f\",\"/knowledge-medium/src/plugins/tables/index.js\":\"3b482689d62f7791\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"887342933181bcc1\",\"/knowledge-medium/src/plugins/tables/model.js\":\"f980a930127676ca\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"d550db43ff475781\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"ef2535e25879717a\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"8547ee03762e2107\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"07202682727307f9\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"eff782b30f98528a\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"67fb909e2f278a90\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"01ac15c69531a544\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"5dbe946f635a3335\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"240a81e384df7c7b\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"f75e88fd795233d6\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"1a61fb78746e9916\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"5c86524db31dfd24\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"309d9fd0e8fe2386\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"1a1e34d97e8806cd\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"6ce838b02f62c686\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"e20f940d365bdaf1\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"88b0373a110360f9\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"1e35f50ac8484323\",\"/knowledge-medium/src/plugins/todo/index.js\":\"82227b4da2e41a05\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"0d37ce62c1e3cc3a\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"2e93e15811c5a3a5\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"bb07ea925e6f1ace\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"e8ef8be0a293ab88\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"4284132c9a6152e9\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"71e6cfdd60b62a11\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"c0f18a28d388a18f\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"b5eaa1c2051113ca\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"71621e3cb2b3f4fb\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"51ce9a74e8018f2b\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"784e10b0575ade49\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"b90e1bfc4553162a\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"eddc5f1c74915dc6\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"75abecc60c5fcc73\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"ccaffdce0dc24830\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"8bd58e78eedfdb26\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"a9ce93e16f23c9f7\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"4e05b0f3e4d8a400\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"22bf05f55bc6531f\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"a767eca6998cef3e\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"655c4a150d1219e6\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"b14eea0ff1115de3\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"4899644008cfe57f\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"93998601b1a8dfb7\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"81d35afb43b90c7d\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"5b9c60d4e47bd930\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"c6bc04f04df1a235\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"96bf440a7aec3a08\",\"/knowledge-medium/src/registerServiceWorker.js\":\"2f87ba910b8437b1\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"edf08a2dc8216a1b\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"f433968688892847\",\"/knowledge-medium/src/services/authStorage.js\":\"1c6f06dd9d4f4f6d\",\"/knowledge-medium/src/services/powersync.js\":\"6399cda464565659\",\"/knowledge-medium/src/services/supabase.js\":\"9b718a6762c88812\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"d4935efbf631e883\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"f6c9c4cdf250edb9\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"a8d6fff6e443453a\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"6ee10d172bce323f\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"bbdef591b41ce8fc\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"3f6b5a4ba02bf726\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"db1071742fa975b6\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"37b90eba3be0183b\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"c12ca9cbca888ae6\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"a860d2b1420bd575\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"ace504d29a7029ff\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"3908256f224fd830\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"bc2860db9990f7ac\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"3b68f2515cc432d1\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"c37502ca6560b4ce\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"844190c143620dd4\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"402ca5d100f7f109\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"fe3654ac30821184\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"236e52c78b895730\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"7cc2bdebd050c68e\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"ebb0e08b9d8632dc\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"f19647135b0b0113\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"455ef7b1cc1c0e84\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"6a7578011f8c7945\",\"/knowledge-medium/src/shortcuts/types.js\":\"e703b02a1db038e0\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"ecdc8a36995653df\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"ce02d4efe296ec5d\",\"/knowledge-medium/src/shortcuts/utils.js\":\"2e542566b7927ff9\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"a4d1de7218ca8cb6\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"39a8ea31b3da19f9\",\"/knowledge-medium/src/sync/byteTransform.js\":\"b9bc5f3e3567cc0a\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"fe5cbb0a606252d0\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"3713553106f42b3a\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"9c7268a4fb3167cc\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"d5803a6b3b79d4ee\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"b3e9021488918f65\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"45da88ac70db5e38\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"0783e95189349916\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"fc2d9f0bfa7590c5\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"af5b3fc5576614e2\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"6e9d830815f2b399\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"ec94967f70ae2087\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"ac84e6a7432a5123\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"054f41c26894b596\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"ca135489fc368dd2\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"fec18bed8ece9148\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"47a02b903e1e4fbd\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"b7a11e82ea2470ef\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"332ac151f5c5137c\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"ab9e7cf303a5a8fe\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"e0d7dbf4393c9a4f\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"dd8a6390245628ea\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"0d133951389e95a7\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"047c639afe1c34c2\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"205c62213ce072f3\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"c82d26d73e9c5499\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"3c18cf6edc4bbe40\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"1f0c08ac813166a3\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"58e5c3e40d6c494c\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"c414db660a4cf114\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"501fb594c9593648\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"91edfe3759f0aa5b\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"4079708f0d13e041\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"7cdbf4f1cddf3cfb\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"9f1d898a02001f60\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"aa4620fb22c359f8\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"52fdb7c92b988c54\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"dcc75b252d825da4\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"0f0f432639d16b39\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"e9b1f8756996d160\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"5ce46e3c9b928267\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"d340897f2a353c7a\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"8206dae53c1a886b\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"760ed28ab068946f\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"485c370e3461734e\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"231998462e049a0e\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"08b89d00c85d14f1\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"07f37da547005fcb\",\"/knowledge-medium/src/sync/transform.js\":\"4106bd61794be5df\",\"/knowledge-medium/src/themeBootDefaults.js\":\"d6377bec204a86c2\",\"/knowledge-medium/src/types.js\":\"71e987300b450e22\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"842d7466433798e8\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"2f2b15461319df03\",\"/knowledge-medium/src/utils/array.js\":\"766c0d4cbf27c477\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"0616c4d04cc96516\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"5b90be9b47734e32\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"280816c44485aff5\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"cc2fe292a9724a1a\",\"/knowledge-medium/src/utils/callbackSet.js\":\"23ded97b8396054d\",\"/knowledge-medium/src/utils/clientId.js\":\"05cb471a211cc75a\",\"/knowledge-medium/src/utils/codemirror.js\":\"b8fbce305b7b8493\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"aa24ce336d915a80\",\"/knowledge-medium/src/utils/copy.js\":\"934fbf07f741ec98\",\"/knowledge-medium/src/utils/dailyPage.js\":\"7d6bf1df76f81e13\",\"/knowledge-medium/src/utils/dbForensics.js\":\"796d434094dc06e2\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"8f5989488084dad0\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"9efbb28b15fe5109\",\"/knowledge-medium/src/utils/dialogs.js\":\"8c585be06b679642\",\"/knowledge-medium/src/utils/dom.js\":\"cbe0c5bfa7a2880c\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"45446bc76be6814d\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"3709f287072e8ff8\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"e0cc8c7c907e9eaf\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"8a0472f8ff998f88\",\"/knowledge-medium/src/utils/flipSlide.js\":\"350283ef4c76c647\",\"/knowledge-medium/src/utils/fnv1a.js\":\"76ca4737a1b786be\",\"/knowledge-medium/src/utils/formatBytes.js\":\"f3e5cac287648422\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"73dea462a54ccd45\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"a53c2147dfa1ae92\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"267eab1302784da9\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"164ebf8e62856064\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"6494f227cd47a9cf\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"3985ce8b22fd40a9\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"05aab23c9fa8ed1a\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"9ddfa3e259d71c14\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"03cdede97811104f\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"66614d2625c94352\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"5c126e2624b54fbc\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"2408396826c8f54c\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"44810ba964e5a713\",\"/knowledge-medium/src/utils/markdownParser.js\":\"ba6fd86069a48068\",\"/knowledge-medium/src/utils/memoize.js\":\"4771d6cff0ffc39c\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"37fdd237a185b2e1\",\"/knowledge-medium/src/utils/nameList.js\":\"a42dd926fa878ed6\",\"/knowledge-medium/src/utils/navigation.js\":\"2567084eabbcf4af\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"540b0ae6703cc0c7\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"b78a908709947b75\",\"/knowledge-medium/src/utils/panelClearance.js\":\"05b8d2541df1e738\",\"/knowledge-medium/src/utils/panelHistory.js\":\"0ec23e9f00f0ca3a\",\"/knowledge-medium/src/utils/panelLanes.js\":\"16801743d16e8d15\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"aaf08441c5d09712\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"533c3bf73912d314\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"44058b1e05a2a668\",\"/knowledge-medium/src/utils/platform.js\":\"23ec6cd8b6482783\",\"/knowledge-medium/src/utils/pluralize.js\":\"2917160fe2ad5e85\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"49883fb342b96a96\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"7e206913003e2901\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"950380c9b709bfcd\",\"/knowledge-medium/src/utils/react.js\":\"8fd375c078aff78c\",\"/knowledge-medium/src/utils/relativeDate.js\":\"313029ae86a6ad43\",\"/knowledge-medium/src/utils/relativeTime.js\":\"7aacd83978ee5244\",\"/knowledge-medium/src/utils/renderScope.js\":\"d6857b50a0e6c759\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"31e62777c6f1635d\",\"/knowledge-medium/src/utils/routing.js\":\"ea0ed2c91968637f\",\"/knowledge-medium/src/utils/safeMode.js\":\"1a15a6daf9154568\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"2066464b4f79f3f1\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"3827299e17078e49\",\"/knowledge-medium/src/utils/selection.js\":\"ca653eb6253e414a\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"b5393e66fe817af5\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"1b898b3c4d6df526\",\"/knowledge-medium/src/utils/state.js\":\"3e540f2e7cb12904\",\"/knowledge-medium/src/utils/string.js\":\"c26f7740b5f148b6\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"b4f78d59d76a8882\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"5f01b9aba0a56653\",\"/knowledge-medium/src/utils/toast.js\":\"9b18d3adc06bd6ae\",\"/knowledge-medium/src/utils/toggleStore.js\":\"9b1dbbb68b9a05dc\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"02669d52d286faf8\",\"/knowledge-medium/src/utils/userActivity.js\":\"ab25da3c0f72ed02\",\"/knowledge-medium/src/utils/viewTransition.js\":\"182ae2543974d508\",\"/knowledge-medium/src/utils/viewport.js\":\"e3cfa2facd0f838a\",\"/knowledge-medium/src/utils/webLock.js\":\"696452b5a8a08605\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"2c779e745f082cba\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"f80962efa6d26a69\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"5af4107942f3a24a\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"32ac41fedbee1c55\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"5f96449b8d7edeeb\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"1f5a4a665984689a\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"b6c81976784b914e\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"c86b73f92b0f7693\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"85ce7b0548ca9354\",\"/knowledge-medium/src/vendor/react-dom.js\":\"5d09788b4769d956\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"30e4f2c2e0e18bcd\",\"/knowledge-medium/src/vendor/react.js\":\"a61f9c94bf30d4a4\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

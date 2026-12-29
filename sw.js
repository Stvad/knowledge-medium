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
		buildId: "692a1528f81f-06bac790",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"56b1696fe997dea5\",\"/knowledge-medium/index.html\":\"56b1696fe997dea5\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"7599f0088f3bc2bc\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DC-xNWqZ.js\":\"2c4b26eb935e2579\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"a7398c0e5091bd99\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BtcZ0fty.js\":\"c1c6eb8e530506bb\",\"/knowledge-medium/chunks/FacadeVFS-C40Q-7lN.js\":\"130b90b672982423\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BS4GhWNr.js\":\"0345e76eadeedcf7\",\"/knowledge-medium/chunks/MemoryVFS-GeqG24UB.js\":\"5a8641114e59c35e\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-B6rsxyBT.js\":\"c7ac1a6684b01496\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DHKqEIkC.js\":\"7b3d378546b95bb7\",\"/knowledge-medium/chunks/Preview-Byz5nI4q.js\":\"7e80d4422911a01b\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DJGmyYpu.js\":\"384a9c8edacd450f\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-CNVw_zYc.js\":\"c889848236dc12a2\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-B23zObkC.js\":\"748991a267048f1b\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-DTvzNe3V.js\":\"87e6d2726ff83d7c\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-9b9pSVvW.js\":\"8965df5e9cd11c6b\",\"/knowledge-medium/chunks/react-BhoF7RuI.js\":\"a954fe62dbf598ed\",\"/knowledge-medium/chunks/react-CHRCbx6w.js\":\"78dd2d10e32b925b\",\"/knowledge-medium/chunks/react-CKRV8ZPC.js\":\"b87c570f81d5a543\",\"/knowledge-medium/chunks/react-DYO4pvbq.js\":\"9765e565fa34af7f\",\"/knowledge-medium/chunks/react-DrC4hGoG.js\":\"c1036216c52e2763\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-C60YC8af.js\":\"13f8785a6e88e502\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Dqo8-L2w.js\":\"4876b65e275226f6\",\"/knowledge-medium/chunks/react-dom-server.edge.production-D7iJxljP.js\":\"808f3e102e1e5133\",\"/knowledge-medium/chunks/react-khsK4cc3.js\":\"aa149ffc4da35b44\",\"/knowledge-medium/chunks/react-tBRPAVnR.js\":\"6df52f678e513716\",\"/knowledge-medium/chunks/server.browser-CgsD6ewr.js\":\"4084aee3a6b751b3\",\"/knowledge-medium/chunks/textarea-BQ_QhaJk.js\":\"cde7aec30dac30b3\",\"/knowledge-medium/chunks/ui-tFn3O3vY.js\":\"761264e55ff60c0b\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"7ee71f9b732f3f9b\",\"/knowledge-medium/src/appUpdate.js\":\"6c5b22baad7e9744\",\"/knowledge-medium/src/appVersion.js\":\"e6b3c71b83d899d2\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"a71763836fe7c439\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"095efcdf67f83cda\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"ed85728702059310\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"ed120f8cc32b2d04\",\"/knowledge-medium/src/components/BlockComponent.js\":\"ef8d725fca5cfdb2\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"1f643c967e13328e\",\"/knowledge-medium/src/components/BlockEditor.js\":\"36700c0140527ac2\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"4ae165b6419b64c4\",\"/knowledge-medium/src/components/BlockProperties.js\":\"34191b42fc53fd71\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"27c03aefdc1f2159\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"72698bdc30568f95\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"ac830f841333110d\",\"/knowledge-medium/src/components/DividerHandle.js\":\"33b53434e2c5739a\",\"/knowledge-medium/src/components/DraftEditor.js\":\"52f0a9ec08c7bbca\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"4dd666b0bfde5ede\",\"/knowledge-medium/src/components/GutterPill.js\":\"7921c2d3143c7ed8\",\"/knowledge-medium/src/components/Header.js\":\"18a828664530a679\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"b5a348f23e41b19c\",\"/knowledge-medium/src/components/Login.js\":\"a857f428492d308b\",\"/knowledge-medium/src/components/SourceReview.js\":\"8702545ab75a4900\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"c9fedb680deb68d7\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"3b29e9ece46d559e\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"f3deaf79941f9817\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"23d8ca44aa580402\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"757007edef7c3d88\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"d28dff38650aa7c9\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"2345a85dd46c29de\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"a401cb45f636fbad\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"8ec80cd72ea89698\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"ad46fd353844eb3f\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"914d54731f2c9974\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"8a29d674fdf3f74e\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"533e0a36290d72c7\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"1b7f9e3a17037395\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"3cd0e5e434a703d6\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"d005c035a7bfe29f\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"c14051d729e80a02\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"942deeb09f52aab8\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"22e904eedcc5151e\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"7b43c692a9e96089\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"d4ac765b643a887b\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"53acb424e5e84b46\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"3f1c7f055b85976f\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"1f5c2feddf292c5a\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"05e06a1dc9c2329e\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"1b225a433312c87f\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"93ee932ed86e148b\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"6999220f77de3481\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"6e35ebaa2b6427f5\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"90b0ae7f42b91aa1\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"f5507ef5039b9d8b\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"df3c9c3baa5bb10a\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"5a6596316b69e84a\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"f7b419e9c0a15cc9\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"88c07e357faba8fc\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"3565d2b340d809e6\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"14a33374a39a192b\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"82704879e98084f5\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"02f9f39a25585f2b\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"cba3e9a225db71fc\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"d3ca26521473df6a\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"57e1cc5f4e39f3de\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"af1aaeed6ea7a66d\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"e2880232960e7e00\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"14d20996c69a3151\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"8bf85f16342e12db\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"5afaca5b4add8f0a\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"1b0dce2f7f9346b4\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"acf8bd5970704119\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"a686fe2f87813124\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"7dfe10a9393671bc\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"dbcc036f920d87d2\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"f283e130c246f3b9\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"e70d86b9e62ffe69\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"439e729f30fb570b\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"8d8993112bf11986\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"ac7cf7bb03784473\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"d41cf314dbcea1d2\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"4aa6195430495443\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"6974c48c18680ecb\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"f5dffb510e0e8e09\",\"/knowledge-medium/src/components/ui/button.js\":\"a39182ebb634ce0b\",\"/knowledge-medium/src/components/ui/card.js\":\"4696c3ff0b10995b\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"e7bca0eae33814fa\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"8727a2cad58573a0\",\"/knowledge-medium/src/components/ui/command.js\":\"4bfe0ed839705966\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"dfa176a87df73575\",\"/knowledge-medium/src/components/ui/dialog.js\":\"5b338a2cb36da941\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"1e0c1e5c301abbdc\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"41062dd7619f0fef\",\"/knowledge-medium/src/components/ui/index.js\":\"88d28890bf0065f1\",\"/knowledge-medium/src/components/ui/input.js\":\"6eb3c1b1cfa2a1a2\",\"/knowledge-medium/src/components/ui/kbd.js\":\"795bd94514e1b282\",\"/knowledge-medium/src/components/ui/label.js\":\"bae0c615ff85b9d7\",\"/knowledge-medium/src/components/ui/textarea.js\":\"292c7a291bf040ab\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"17208ffb02ab25a8\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"95739cacae92b5f7\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"98465a9cdd042462\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"546d71436b787fb1\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"68c87a19ba066135\",\"/knowledge-medium/src/components/util/error.js\":\"924a6bb8c2e5f301\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"9e01836db0a1481e\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"55822a0303feaadd\",\"/knowledge-medium/src/components/util/suspense.js\":\"a098c49dda7c932d\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"b76ab3dd7e36c102\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"f3f2be99e0e05a73\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"ee3ed8728898f7a4\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"17d93cb34c3f0ca5\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"dc590ffe6e2e06d6\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f1038505c4592c87\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"656061372f10f012\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"8df02390d2d073cf\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"48fde28610fcaf0d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"4696d40adcb1c25c\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"1713b6d60a354d90\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"2463b43709bd0e05\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"ff41ea13b96559e9\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"5234eecc26da0c80\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"9a1cee8de68fb6e2\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"a26ecbc77d490915\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"5cac5973df1c087f\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"1a6ca78d62086829\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"2121f78d27b04e16\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"309b023361fbbb2e\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"3c0abd66232abe2a\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"d0006ed68b7048ae\",\"/knowledge-medium/src/context/block.js\":\"4ca597760425155b\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"6b83c6b6b6c6c213\",\"/knowledge-medium/src/context/panelControls.js\":\"046fe99fd15b5d48\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"67d198e00579b583\",\"/knowledge-medium/src/context/repo.js\":\"e1a3853e2e066e46\",\"/knowledge-medium/src/data/aliasClaim.js\":\"d0aff071ff80026d\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"9f0cc1db38a21509\",\"/knowledge-medium/src/data/api/blockData.js\":\"999b2c8d49c4c17c\",\"/knowledge-medium/src/data/api/blockType.js\":\"5e4302e97771532a\",\"/knowledge-medium/src/data/api/changeScope.js\":\"c23c810f3383389c\",\"/knowledge-medium/src/data/api/codecs.js\":\"1cb3b7dee7f9b93a\",\"/knowledge-medium/src/data/api/derivedData.js\":\"f8d7a8542131a59e\",\"/knowledge-medium/src/data/api/errors.js\":\"d53e96ef7c268b1d\",\"/knowledge-medium/src/data/api/events.js\":\"6fc60e3a94545a62\",\"/knowledge-medium/src/data/api/handle.js\":\"1ac5afe011356aa9\",\"/knowledge-medium/src/data/api/index.js\":\"295e9197d717c565\",\"/knowledge-medium/src/data/api/mutator.js\":\"4ff879c711b2aaf6\",\"/knowledge-medium/src/data/api/processor.js\":\"f12d3db0577200e6\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"5899659403ab4598\",\"/knowledge-medium/src/data/api/query.js\":\"a34f3f279e11433f\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"01a62863e6f25165\",\"/knowledge-medium/src/data/api/schema.js\":\"1ac5afe011356aa9\",\"/knowledge-medium/src/data/api/tx.js\":\"1ac5afe011356aa9\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"237b0458e16eb3fe\",\"/knowledge-medium/src/data/api/user.js\":\"2417c2b244a07c8b\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"a16c0bc0f7c45f3c\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"f97d353310cb4601\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"11eff03508634646\",\"/knowledge-medium/src/data/block.js\":\"1da0f96b76e23bdc\",\"/knowledge-medium/src/data/blockCache.js\":\"19e42a98728656be\",\"/knowledge-medium/src/data/blockId.js\":\"ce98bc08958d81f7\",\"/knowledge-medium/src/data/blockLiveness.js\":\"97b2c90a702f34da\",\"/knowledge-medium/src/data/blockMerge.js\":\"36bb04492ee24748\",\"/knowledge-medium/src/data/blockSchema.js\":\"4dfa78d442bacdcc\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"a0ec4b014341d361\",\"/knowledge-medium/src/data/blockTypes.js\":\"530b66566dc5dc08\",\"/knowledge-medium/src/data/childrenView.js\":\"947c1ae3aefdcf08\",\"/knowledge-medium/src/data/clientContext.js\":\"cbae284237dd49bd\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"ea388e77c4e5da86\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"226195b99469a9d9\",\"/knowledge-medium/src/data/derivedIds.js\":\"47956726cbb439c0\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"3b6a5c60bbf871aa\",\"/knowledge-medium/src/data/facetBridge.js\":\"f83486ca9e40b076\",\"/knowledge-medium/src/data/facets.js\":\"94fe07072ff93009\",\"/knowledge-medium/src/data/globalState.js\":\"0c9ec5a14416f703\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"5bf7d3fcf57d2e4f\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"2df8f174862ebaf2\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"66420d9198fc6219\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"3ff0872d40463b94\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"5eb73052889caec1\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"2ba78589e7217c58\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"38bb7904be9fca07\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"fcc65393852c4858\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"6d30aa042d37c3f2\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"c00eae90d61a059e\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"4ce2ae7a1d98120d\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"2a8f545519896c73\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"0ae943d353bd050b\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"087216d79f9e5dbf\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"dfa2915f0197bb58\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"4f9fd95c423c1387\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"c61f8890decb7ff6\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"a057fd284d708266\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"0c3f626c499fc9b8\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"dced2c69b0c8f251\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"27240faee769ff73\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"403025752f33f25a\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"b72451d2fad39945\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"499a268951fa779d\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"3b3d4474e176bed3\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"19fdc9a8371c8f1e\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"8ac0561534652139\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"df8b91581275d729\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"cfa8c5870f7396df\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"52a7c536d8b00a73\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"8867130e6f800109\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"5dbfc7d9c19e65ca\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"6c12432511bf3b8d\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"8d67607a444f8b20\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"7aca037ce9b2cb93\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"ee21b4f5d60b6e82\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"8b1a46bb9510b61b\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"d3a577d779764b9f\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"2198d8046e583fbb\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"763312eb21fcddcf\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"7fe2b2b5e43c68a9\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"0a657b92ad0b91d4\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"327771c06e35e143\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"511e103ed517e02d\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"edba967a4ed24286\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"fa4f53c56fde4a60\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"ec0a7dbfaf55c2d0\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"2125bd66e1e7ca14\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"23bd2205fa8772a8\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"da03276cca377e0d\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"2dc207240208da7a\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"c2d97c5e6fd3d405\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"9255b704c3a2924f\",\"/knowledge-medium/src/data/invalidation.js\":\"2b29145a20cabd12\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"5a83b6c1d5dd3b4c\",\"/knowledge-medium/src/data/kernelPage.js\":\"9aacf0d3856d1fcf\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"ca49877a87bf874c\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"de52f5ff44a2e342\",\"/knowledge-medium/src/data/localDbStorage.js\":\"fc04f7c04503692e\",\"/knowledge-medium/src/data/localDbVfs.js\":\"a93b87799a81f4fa\",\"/knowledge-medium/src/data/localSchema.js\":\"5d7f60c92c409e0a\",\"/knowledge-medium/src/data/maintenance.js\":\"e63c80b9a234ccb6\",\"/knowledge-medium/src/data/mergeProperties.js\":\"3d828d406bf75f52\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"1ea579d7e81283c8\",\"/knowledge-medium/src/data/migrationsPage.js\":\"4e0486a49901758a\",\"/knowledge-medium/src/data/mutators.js\":\"638a92d9c75c7e56\",\"/knowledge-medium/src/data/openEditorState.js\":\"8f51b6985a10c76d\",\"/knowledge-medium/src/data/orderKey.js\":\"7536d9afb6aeaf1e\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"165daf1600d82098\",\"/knowledge-medium/src/data/outlineSurface.js\":\"59917a69f1907ab8\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"0550fc2848120ca5\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"280b52b699cf0f43\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"caeadf96da9fe029\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"c428d58f1439890d\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"37d66046ee98bb16\",\"/knowledge-medium/src/data/properties.js\":\"5017e20edcaa5c66\",\"/knowledge-medium/src/data/propertiesPage.js\":\"f448d4bb737648cf\",\"/knowledge-medium/src/data/propertyChildren.js\":\"d376c53dabb6a28b\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"6746b5a162d52ecd\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"058079a872540271\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"7c4d5b363d2e1be1\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"4a0293bfd12263f6\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"ea17c5763f12bbe9\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"e2a87ce882dbac4e\",\"/knowledge-medium/src/data/propertySeeds.js\":\"3e7386abff6c71d9\",\"/knowledge-medium/src/data/recentsPage.js\":\"88e0af6154d5f05e\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"1acad3b0f9f72b15\",\"/knowledge-medium/src/data/referenceBlock.js\":\"8df359917f6a7765\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"cd738e9a12e125b7\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"8c796c364a704a27\",\"/knowledge-medium/src/data/repo.js\":\"0ef0b03c48f97ac5\",\"/knowledge-medium/src/data/repoProvider.js\":\"5b5f716f0253a3b4\",\"/knowledge-medium/src/data/rowProperty.js\":\"ad1aa2295d195aad\",\"/knowledge-medium/src/data/searchFilter.js\":\"de52103613e8f79f\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"1f6b3ba4cd958c80\",\"/knowledge-medium/src/data/stateBlocks.js\":\"9ea57f60815805b7\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"3cd7d27aef63cb53\",\"/knowledge-medium/src/data/structuralInsert.js\":\"2abcbfe27c20afc4\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"1dc5c0c75bf1b603\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"df7849b401b935e5\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"baabcbfa7279e6bf\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"cbf7026c7e1a7887\",\"/knowledge-medium/src/data/targets.js\":\"8e8077266e510d21\",\"/knowledge-medium/src/data/typeColors.js\":\"644e6081db932046\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"d893f2d4215b6fdb\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"29925b0d899747b3\",\"/knowledge-medium/src/data/typeExtraction.js\":\"c7c31fd11edfd552\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"2661abc380b71370\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"99c7bce2fca3ce95\",\"/knowledge-medium/src/data/typeSeeds.js\":\"b54e588c31d10efc\",\"/knowledge-medium/src/data/typeTagger.js\":\"520357577d4024d9\",\"/knowledge-medium/src/data/typedRecords.js\":\"9802ed3304fa217e\",\"/knowledge-medium/src/data/typesPage.js\":\"f78f50d0d147f5ea\",\"/knowledge-medium/src/data/userPrefs.js\":\"519d6d94200945a9\",\"/knowledge-medium/src/data/userSchemasService.js\":\"59ee562e68b250f2\",\"/knowledge-medium/src/data/userTypesService.js\":\"979fd4645836d593\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"ca942ec75093b7e1\",\"/knowledge-medium/src/data/visibleChildren.js\":\"2210810baf9a33a4\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"2e10ee8b79f536c0\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"90ea13a27a1a2e45\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"70c021378296220b\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"ce3d75d93fc2886e\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"7221fb1890ebe842\",\"/knowledge-medium/src/data/workspaces.js\":\"f6ac40e6a3616d1a\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"43e193e59da1f274\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"ed97741ca3b9e885\",\"/knowledge-medium/src/editor/atTrigger.js\":\"c599ff42da782a84\",\"/knowledge-medium/src/editor/autocomplete.js\":\"2a22930a193e7583\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"c1dbaa9021044dcd\",\"/knowledge-medium/src/editor/contentFlush.js\":\"40ede3c1429016e5\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"a6bda642c9c00b78\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"5bf4eaf5d47f2a29\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"22f9710e883f277d\",\"/knowledge-medium/src/editor/insertImage.js\":\"bded98f3f3afac8c\",\"/knowledge-medium/src/editor/openReference.js\":\"58ed64fa38dffde3\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"9e0a07a75d6d0ac2\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"a38d01b2f727599c\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"7b48e32bbe7c37d6\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"26c845218cdd6415\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"ebeff62f8b9dae52\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"c3c10bc2251d612c\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"c673a8d3d9d88a5c\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"7ecf061dc31a1a4a\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"6e788734d0511a83\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"22a1a18ff93af2b6\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"bfb883fe8425dfc4\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"7a317367c19243b2\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"ac32bfceb540ace8\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"f871b4c0e7d9b9ef\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"0874dcb3837e3139\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"b123a5cceb963eb3\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"5c5a7407af88efab\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"409cbfb4aaa417be\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"039d434aab5c991d\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"c910f353e29984a5\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"5450d097349361e0\",\"/knowledge-medium/src/extensions/core.js\":\"3419fadab1f63fbe\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"a59a091d2f751406\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"c00d4671b630ae89\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"f60fc6934c612945\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"8d1a305ffa9c734a\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"7fd8d0f40f459263\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"a3b3938f086fa7e9\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"b1ebca0ecddf22d0\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"0184769701f641f7\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"ce69cd323a84b6f3\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"73cdf4640bf2a792\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"0a3015b976cd9e46\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"69ecc9e11f6b7dc8\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"3cf84b82e88e34aa\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"7a59064722d2f43e\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"3c241571e146e4f6\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"5c3f301a7a4745de\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"e562f3e67fed2c7a\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"e4a1bb86d6177446\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"0302266619b26216\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"69bb2e4022c13c37\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"761884111174e198\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"2720205f3261eea3\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"3c85aa336ce246f9\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"d7b95da989464710\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"1f756476b3a6f589\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"b1fa5edc84601c12\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"7a0d7ef076171434\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"063cdbea34c96891\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"0c747faf0f4c1a4e\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"9c790c7b8369d400\",\"/knowledge-medium/src/facets/facet.js\":\"72c2b29b028ac9f3\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"e112d5bf549268b6\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"26183cc949446c3d\",\"/knowledge-medium/src/facets/togglable.js\":\"df0161f8ef2816a8\",\"/knowledge-medium/src/facets/variantFacet.js\":\"dc334f1cb9f6ce09\",\"/knowledge-medium/src/facets/verbFacet.js\":\"f2b597e48f460431\",\"/knowledge-medium/src/hooks/block.js\":\"039fedc5451145ba\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"de56039f475cb26c\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"fc29470a0b6cbd9a\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"0f72e6141dd161c3\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"345f53667f356cfa\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"ee60780b2c6f28ac\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"2e3f5606175e1ad8\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"4d4561e2caadfe11\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"cdea42f68fbef355\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"af7ba1a30091d5b4\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"2e2f04a2138ca2e2\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"a31a548b13664c1b\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"46a4c67126111470\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"a45d24d8c12eb451\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"e260899b22053a8f\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"f440fba3323d0601\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"7247b9381c8d18b4\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"f9a16bb6393376d6\",\"/knowledge-medium/src/lib/utils.js\":\"a137ea0e69117a57\",\"/knowledge-medium/src/main.js\":\"0500ad44b8dc50ab\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"0e27b55a74a749ea\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"e9fea766c29167b2\",\"/knowledge-medium/src/markdown/context.js\":\"f40d80445d94432e\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"a29a10787a4d39a0\",\"/knowledge-medium/src/markdown/extensions.js\":\"da0a159cb2aa2c81\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"ed4a900dfa20acc1\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"f2d9bd81a5cffa7a\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"9036dd00bca22950\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"aae8280718aea870\",\"/knowledge-medium/src/minimal-editor.js\":\"88badbd777aa5790\",\"/knowledge-medium/src/paste/armedCut.js\":\"ed6609a87d3f6241\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"01679bce9c371a37\",\"/knowledge-medium/src/paste/clipboard.js\":\"d86bc866d444fcb7\",\"/knowledge-medium/src/paste/decision.js\":\"a0b6f0e4493fbfe7\",\"/knowledge-medium/src/paste/operations.js\":\"8d4f8f4629640ddc\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"03f0a1a4efe231e1\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"2f67e54907031a10\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"11265492b6cd135f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"413e44132a5d665c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"b11eafa145893677\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ace158663134cb1f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"38c083b76b6fd832\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"f1123dc854e50a3e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"0d786573915e4442\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"2775eb68b2e348f2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"f7e09d16d27a33b3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"e0dd4c66f6baaa45\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"5a5796051671f586\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"d5fde720ef6acdab\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"6fe44245c3ae62fa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"f4092f4529efd315\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"7de2fdcddaed22d4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"b1594cd8fd4b49bd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"205f106513cc3801\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"1e8c194ebd74dcda\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"eab62b4336b49c9e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"8b5231bb8b45c867\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"ce7942cd7fd7f4cc\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"feb54d9d88867b40\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"3e86e05f2ed9e949\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"09fa7e4fe75badd2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ed1b250cb8c769d7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"8ec5a82cb1ab14d7\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"4b62ec86cd886085\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"c02d950cb09a8209\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"dce515cc3dccdae4\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"327f9995de48e0db\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"f5e36d80f2d5e804\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"c51fa684e58c59f4\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"77db473dbae4bd13\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"8ad72f4a7a5f8426\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"f9961e84a7af308b\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"43c94e86fe539073\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"68f8442039a16216\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"715ae840bb982893\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"2f52ad6a77140794\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"373d96587850f93f\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"64ce35d297cdf6c0\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"e95ae39871195f2f\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"9b833557f8e5431a\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"146d6fdbf416437f\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"b020d02c8153794a\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"49ff770ebda7842d\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"023bf7882be1f39b\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"e9f34383b34c811d\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"2db6ac17462438de\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"f5b804dafdbcd55a\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"542e032a541316a7\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"75d088191dd40702\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"65dfc1da732e5815\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"dc75e6ec757b89c2\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"0a1f1ea16b556102\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"e78cb1f30a9d1865\",\"/knowledge-medium/src/plugins/alias/index.js\":\"3d75913552a1bd08\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"908063d1653a8d5f\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"97914aa44cfcbcbf\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"876e51bdfaf6e417\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"da8f0bb635474289\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"cb1288f938727b88\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"6bcaf9119f6cc6e5\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"ad7a3ea8f4b90ebf\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"fe199b8d6af5fab3\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"8e533887b81060a1\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"0bbb55e0038a4748\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"f422ca1489ef7684\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"44a9269092e91a7d\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"2b4c474f72164df3\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"3dffb316bc2d3f85\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"7142c27734b390cd\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"d71767118bc8c9d1\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"2a8439f6b28555fa\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"be84c43d2b4d7598\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"98a7e7ceace6242b\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"c0a2efa9ea688535\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"22b9c59122430184\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"5e5af638dcc68d87\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"1a0a32db90d35af3\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"f2a76e5a2b529730\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"f095969aefca0e70\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"55c3a0cfa952bcf3\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"68b77f7e0dd4c414\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"4db8a23ebebd7a67\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"01bf35c7425b1d8c\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"6156c54de060611e\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"11732ced8730f399\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"b08c3c972d1cf304\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"64a3b7ea350352cf\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"63151cee145365ed\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"487abf8c12df7241\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"9688588d702f24c5\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"fdc9b2422b76c358\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"ecb200c003091fdd\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"c742b8e25ee6fc51\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"af069ad2f7be9761\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"91d6d98171bdc62b\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"4924b86b761bc680\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"d8829c87b7b750b9\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"f02e57a2bd6b87f4\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"cd60f7064c224fe8\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"9887138549c33b72\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"1fdce4a624cfb2bf\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"dcf74863ca339516\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"2d0a9726ad59c487\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"9e125c310b072eb1\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"74856c9d875c494e\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"68a99b820c5026e7\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"57c5128e31069a6e\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"56bac448b9cfd34d\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"ee6881ec31931cc7\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"85993add4741292d\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"1e0bc7e9c598aae3\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"a64ec6f3f3d0df81\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"214f692d779d7158\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"4b6678e0635941a7\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"54b0b71cf0cd049f\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"f7585f0898c6361a\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"acd4ae18135b31d3\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"568cec6ea86dac97\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"b377b58aaa2a95ba\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"ae8bd6a3ccc1b4ba\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"4fcc2666a81cf6d8\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"764c77e550696ab6\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"c2716a7560f4934e\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"23ee0a25266d5ae4\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"b23b84f6dac8527c\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"9c0bc1c00198f3a4\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"dfbc5a7f7a852c8e\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"03f3c3fd86dd28ef\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"4c8f1f80b90cd9b6\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"7e52a91d22e2f6e1\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"8f303604c25e8347\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"055095ccbeda2757\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"03b0e8965f71831d\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"e6d01544f4ca568e\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"e3a4f3f19ddbb857\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"183d3b36de66c9f0\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"1ffbb92b92ef520b\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"3ac573b8892373f6\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"15ef88735a1e7c59\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"a8f1c8c3921ffa6b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"199f4347f683eec7\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"70c79abda7832be1\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"1fed25ca6209fa90\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"297402ece2d3b3bb\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"97461331f8e37bdc\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"063004dd4493c968\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"53737fde9842f7b3\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"2d793b4b1d9a2fd0\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"d1a05894b422dcce\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"e2df0b12ffeeca5b\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"7d0f952af13870b4\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"b76ce705976106dc\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"5599b43b23be065a\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"1e20cfc99327ac7e\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"d30725d068e166f6\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"e28609a70b0b4f28\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"9b3c20ffef4e791f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e9e57247f5e4d5ed\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"cb5498c146895110\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"90c18f44f7a8b565\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"6dea212f7000baf7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"05aa14f9982476eb\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"01a2c8220f9fd94d\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"23ed50b11ea336ca\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"c5bca23755779994\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"5d658eee8fb07c61\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"5a59d769bd580c49\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"0b23d12349f058f2\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"0de380ac8ff4f9c6\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"364e619218ef79e9\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"1f7743038c6b8726\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"aa8ebb8b7506a525\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"060bfb893e86edc8\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"b44a1403dc5f0295\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"268c0d0dd1863f40\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"5da370c0a4b1b68f\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"7689682dbde2011b\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"f05c24b9901aeb9d\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"38d1e0f3708839ce\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"1a890192b63f7d40\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"373fdcb82f042671\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"750fe1ba8c7f6878\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"7be088eb8b1f939e\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"1813783304f16b14\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"8fbf9e2046dd6c86\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"f561e6cbe93cb7d1\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"7e982f395146a5c5\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"6fc64764ff38e6aa\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"d0bcae4742632a0a\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"b285f6efea0d2719\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"be3a4f375608f358\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"54e6eeaaf800c95a\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"8815212e45bf5f98\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"bf62790c15bc5ca7\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"7e7940827174557c\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"96ca8fc585e4abc8\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"ce5fc22f0bedf5b3\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"69484430a906fdc7\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"7ab48e89d28e8384\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0dc458ff90993846\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"7e165e4641022e60\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"cff5d649138cc704\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"3439e7df73dbf998\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"241fa84a1ad0c695\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"2d8d753f403e4502\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"a0805f3e8d90193f\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"a2ac78b13493e3c4\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"70f514fdc158ae38\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"e9cbf79a3170c3e5\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"4f0db598dba7c47f\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"bc349a727b2ba263\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"e8cf20e396c13a48\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"d8983bd8b0c41b9b\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"d488876c55604bea\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"0e2d8bde7b5d76be\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"770b3659133d3391\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"eb829ed31f3c5f5c\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"9b12a2eefed0f15a\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"2c00fef1649c8d1b\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"3dbe6af730bf8280\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"c7f23d8454690e02\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"87fe1395dfa8a97c\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"bcc771cd05ab59e6\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"704c44008c4bfc07\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"8c84508d9652cb6b\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"b0d2f6ae91121543\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"ef08869c2aaed44b\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"57c1bdd3d548e413\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"403d0f64a794b3a3\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"b4ff12941d759da8\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"e38f46222426579f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"70b6306fc4651101\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a50e442f9f752be8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"8307151584fd5f18\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"a97ecb5ccd08d058\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"445fbd82774a5e54\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"b36f938ad415c629\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"7ddc5c97f4cf5653\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"8ba51c132af254af\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"c565a83839657a3b\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"1009bb3383df82c4\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"9c6981f61b32768a\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"4d8526ff6c0e72f0\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"aea5e4642fe86952\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"45dad1d83af93ee1\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"5e78a3a847f65eb0\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"3e5152f92aa97e60\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"712ad5104b9155e0\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"54d270732163d7a8\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"c65820ccffa4b95f\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"2074611ba292f986\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"7f4072b5eca6e702\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"e4eb9d142af42efd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"72cd33235613ec34\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"409a6ac18f6b5c6e\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"5b3ce89720eb69c7\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"98f732de141548f5\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"c5f1cdb0afcee1d7\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"49f6cdc5034c8648\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"b0ebad36974c239d\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"cdf6288e0c2c8e0c\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"dfe1d6c48e4dedbe\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"b52aa1416f8e0495\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"9c1471a7c5c780f2\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"09b67a4026f21efe\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"d0538533c7a443bc\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"a31b79812a1cbb9d\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"57244f82dd74402c\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"768c780ccc47e437\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"8db3e7339bbbb234\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"de33f5d818a1eabd\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"7d082e95251d2e6b\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"4e056e95c6b28003\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"6b8ba8f744df106c\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"0050cce34a876eb6\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"b4e866191c4ef4da\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"00fe68eb73773bdc\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"0d934b60078f3fd6\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"5422093fbf109a83\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"bcf58e8bdeb69cd2\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"04f8bafb847f56c4\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"6ef15bd74f67e459\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"74334b9f808b40cd\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"cfac467d59c86142\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"d351721902b765be\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"cb5bb0d57bb3de4e\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"336a7c0a22d38091\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"91c5397cd919ff53\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"98198f738ac08ef0\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"d07c40e0f3e74197\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"a4b24f8b9dcd6e63\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"0165edca2c4bfcf8\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"4f5080df0d1a697d\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"bf9727edded86787\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"2b41f502670f9c52\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"e7f8fba823f012bf\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"2a5d706af0cdd67c\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"ff348166ad81fde2\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"d7469410f7934c05\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f433839187dc85c9\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"4d09fd407443ddcc\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"35b818279488ba37\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"25496d09c6973081\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"ce99478f38bb798b\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"90879503e8d79050\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"5b00133ef8d0a686\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"f13758028db2da74\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"61eceb532fe8351c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"7c37e3f2feb669b6\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"197c63ad0268fb38\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"321f5d72ba534156\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"e9ad460fc68fff09\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"abf5f2c8cf25fc5e\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"e983d44877c82ff9\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"02e9e6df48b16c09\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"7f70aa083bd2418c\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"4ee3ac3efc2409e6\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"6ab7437e82e73a73\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"c50eeab88ae0ba6c\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"b73d34cbb7878ef1\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"e04d038dc500be1c\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"77c06481581e3098\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"a75306439a1318e6\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"270e5d534f9974f5\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"3d9274c6a35c2608\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"34a5fa767b475854\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"90de0afa14a37d37\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"db5499a10704ef24\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"48ca6124dd8fde67\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"dcf209db9253eabe\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"7fb8b7142b8aada3\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"8c1427baac6dc606\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"19e025a5572fc684\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"8a9b7f2dfa35df33\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"d44f561d753f927b\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"745d1409fd8f89c4\",\"/knowledge-medium/src/plugins/geo/index.js\":\"5a832f07901d5f70\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"efa3c620f3bc65d0\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"874ee0f1e61c8c6e\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"c43f15a8620a28b9\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"5d3b390a73a87fba\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"05bffa7254eb8d29\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"a261d33b78c0f126\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"17e111034954a3fe\",\"/knowledge-medium/src/plugins/geo/query.js\":\"3e4167368f54bcf1\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"183d34920576fc09\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"a24a73f8163adf39\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"fa56cfc86be4b786\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"4285ebc0159002c0\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"3351b2df6201f4d8\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"f0b53d3fd5adc3e4\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"0cb09668c751666b\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"786c06b1513acb24\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"7efcf178e5ade6d0\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"01825b79f81e536d\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"cd4c458bbb640bab\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"fe7badd3529b0325\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"febebeb806ca6c55\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"06c6820c8c27a674\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"8074bdc4a0af9542\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"f6d477089293fcd1\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"ada0bf92adc5e1ef\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"f50c4f716de0c083\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"fae0f7816b20d1bd\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"c6bfaaf67d35d2a7\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"0bd8a2388ff713c8\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"5f80720e05e50102\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"4fdc2e0e26be2afe\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"5b0c8d2082461468\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"952c062973df08d2\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"e7841f7c42bbbe4d\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"067193658202c1ec\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"1d0ee358261d73b7\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"090ed4d582cb0796\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"5d3a28ad9df3214e\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"e654a371add6f8a5\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"778b5bb717a00df1\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"79374c495e182489\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"2fbea02d87b8e6ca\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"6ea75aa6d8031365\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"90308e61b9cffd4e\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e6a8906535130f4b\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"8cc43f7fbbdd8800\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"4abb7921314244cb\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"ba0a2d38371daab1\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"484f0df00d37d297\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"b92c2aa02492f635\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"4020d29797ad269d\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"76a05f9d6151d607\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"73e5fbc9ab59ec45\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"705763a9758b5be3\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"19508aacb9716c65\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"3cc30f340762c360\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"b86adb94080d47f3\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"23a52c486fd77a30\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"1e4f5136e5721496\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"7195e11afcc24df8\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"a4528fe5619b59c1\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"1c85d2058b9426b4\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"caf00fa217f5becb\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"c9e57a590e0c355e\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"7a292396dc82aa16\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"fa64b99ffe84273f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"58439caa5699ff7b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"ca3a29d488286d86\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"5e4e65cd6a4ff49f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"4630be44e1af48b1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"8f79b90a7612c326\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"a51e83b0cfef3581\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"fc8b43be4045fbe6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"14b24395d84ba851\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"8d3d942de037fd97\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"dcc7973598765ab5\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"f8b312692ed71a86\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"b1c7feeac8e1e60d\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"9ad4fdccd5a3ce0f\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"408a0f222e5ac451\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"4319d815971a1a9c\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"dd41e3248d30df3a\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"233302d6e09eefee\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"196edbea3e00b004\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"e07128c5f9e8a7b6\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"d3f1d848a47b5628\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"b1d6bd7e1a51f7be\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"6245746abc5894a2\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"63b809c69c1fe87e\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"3e11e3e54cae9a91\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"700593165109ce08\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"90ea7e3fad620195\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"5cf486e181ff0c0a\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"76c7b25e655f44a8\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"9239ae46c01aefbc\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"8fd00167386366a3\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"69d7128d676c1ad7\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"8de7da24b2d0a0aa\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"9cb1a528d533f19d\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"2323ed6f445183ef\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"e615d1756af6050f\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"8f08518f8d10b743\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"57f5131fee2e1da0\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"5203e08fa0ebe505\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"2b4e81509a3e8123\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"023c827d85f25050\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"568371258f03f49c\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"a4d07cbf98098227\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"eebb99a310945832\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"004a787772da75b8\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"4b870490daa05427\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"3e5032cc049d88a3\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"586cf99da9911b55\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"238312cb142f2531\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"2825cff6f5539b9e\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"0f5a352a52e0a4a7\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"91bec1eb25185dec\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"8202f864b6047f3f\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"76d02c3d19c42849\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"fa0f555f31522c14\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"541dec379b246495\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"ffcf0d997352c59c\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"514cdb5dce82eee8\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"9424c608e9ef6f63\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"af0569dec5830c65\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"923f50913376a1ea\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"ef50f358436f9343\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"3f95f665031cab6c\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"0b0cc9f2ed4a097f\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"70dcb89969b7b9e5\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"e41f7b201aed5c25\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"34943a7c1d31a226\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"74ed03cb087ff85b\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"d15441528bfa6981\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"fabfc05853787d84\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"788c740a4d680ce9\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"d16b9c1ee57d51df\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"21ef1c703392f8fa\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"a037d0cd3bae6032\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"1cb24291e7a90140\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"8bd66ff9d85668a6\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"7edc86486e466ece\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d9447b8b595f9a4d\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"ae26e387b7e9c853\",\"/knowledge-medium/src/plugins/recents/index.js\":\"4c99f1da2bd668c6\",\"/knowledge-medium/src/plugins/recents/target.js\":\"b92f59894d34a5c6\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"d55fa8f2943a557e\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"93324a742d960f49\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"d60062397ec64118\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"c7ce93deb7f7707e\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"8b786183831c5325\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"db2c37c90df53d7f\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"aa6fb1a04372813f\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"d2677fd0543cc81a\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"01bc3b5f1798d50e\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"72e796bcc25ef45c\",\"/knowledge-medium/src/plugins/references/index.js\":\"9c2f71da1f30608b\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"e07107a6301bbe4a\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"e4e8e637d1d855d1\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"8310b17ca94e2b3b\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"03d9405cf2dfd4ef\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"3e29ab50dda500df\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"fbb8e085e3c69d2e\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"0fafbfcc3b558c7a\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"5aa4425cf2dd633f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"81def7af3a59ee03\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"eef6ecbac92fdaae\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"40c2b02124b5456b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"cd9bce7eb8f23017\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"27c8a5e7d0b55e97\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"3e4ae9eeb85c5408\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"dd8c166c58401e6e\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"78930f7d8b6060e0\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"3f5e5d0a801f876f\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"0465f715d80ba0c9\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"1941ac61c78da0d1\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"c6d2b944e2236705\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"c4ec68f989e22797\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"3d6a7eb1602dfbf4\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"f7e95aaabdee1eaa\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"8c3644e6c410bae2\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"c41f51db53f35a53\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"49672e3261be5967\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"a9f29974853c7041\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"33d3bab931ead6d8\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"11379b5c96803849\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"ef56049b144179c5\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"d0fd939a348d55f1\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"cf5226d481062944\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"d4264a9de791ce84\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"6e8981deb116702f\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"ab1675ef6a316272\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"e12cb420f18f22d3\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"611daeeab3e21819\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"72cea08a9891d10b\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"ab6d941ccadf2209\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"120b449d0c95c758\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"359947ba67c68404\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"adc0cd319a32faa4\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"c4cdc5ab1fa662da\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"16b092d0c48ee833\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"66cf267b8e107a7a\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"afae33919e1c371f\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"97ab120e8e8704e5\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"84a9e278cc84bca7\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"c1e5d29aa6783b9e\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"646824a47a675fda\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"c51f4188dbbe2b12\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"87617608706dd8d1\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"05cd4cda5015807d\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"cf1f84324f7012e0\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"17e2e39ee5d766da\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"31e098462b5b8a19\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"a186abd330470208\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"3378ed5888bc37ad\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"a20c001a90822af1\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"149b0c3978b67066\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"8d49da34c1764385\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"69e377fcb6413643\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"042095f662bd288e\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"2305685e343ef0df\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"7d3bb2dfc4e83249\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"54378a5fa3f855e3\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"e86a4d980b52019b\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"f97981859554426b\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"bea91fc6d649d7a2\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"82d58166e8913336\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"f4b29fabd5122a5c\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"3806b04a3c243d36\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"68e83e0f3c83464a\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"674274acba5d95e8\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"39dcd313aaf21ce5\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"6f1a0896ae8f93b6\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"104485a17fee0e35\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"de096f9d09f0d4e4\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"8559819fd88d1df6\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"5592c48b114c3fb6\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"dadcf69aed0fae41\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"eb049706f2d68538\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"105382627b79c3a1\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"a201abef0200745e\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"d9dce8624a32516e\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"54297d84962a35bf\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"87971c86960619c3\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"21954786fefa3f04\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"229cf2dc035999ee\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"a996842458a2569c\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"9d0d78eacb1a7743\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"84f3f5ecec62f591\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"f2a6113588153014\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"a9af2d4d8ad3f946\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"57c3ae6bb22c6a56\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"36e41cedc64ee0eb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"10f62b25176fc799\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"2da8863771f65d6e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"60d2386c30313378\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"cd13a48cf6227f62\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"e152d5714182239f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"a90e212624cdb5f5\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"e31ed4bda6065022\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"9fd494bbe513cd02\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"b2a0e5f4ae9158e5\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"b760cae25965d5d5\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"e6053603c04d7c3c\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"44721a7654bc7f8a\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"bd9224d8b7925e4f\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"052c4e0948abb6dc\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"b9ac0d27ae129266\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"fd845892ac230d46\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"a6a0045c882c9c0b\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"b5431f0f1a0f05d5\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"5e2d7a852d5f644f\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"2bde71bf6a32f7b7\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"e4331a816d8a0a56\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"2a9dae6b9ccc0d61\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"30aaa71da8a409c2\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"51a772d9aae3ff94\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"ce5b4e0bf8f3279a\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"df8f871098e5f041\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"ba8f26639ac4212b\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"f8ed90e459eb2e83\",\"/knowledge-medium/src/plugins/tables/index.js\":\"3030367318c65bf3\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"033514fa296541bb\",\"/knowledge-medium/src/plugins/tables/model.js\":\"c65bf4df79ad8e9c\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"9caa85c2d05d97b1\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"7a1e7acdca0f19dc\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"bf593c88f67bc9f0\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"a60852d071eb5f4c\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"35d8f23d84c94235\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"3723b4cef0d05ade\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"7e08c6dbd4abd0ed\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"cfa1a554524fea74\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"fb858dc8a13b703e\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"a7832c3afee8ced2\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"0c2ee5b4d81cfded\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"749132cc2068623c\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"6f92b552d3d464b7\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"7f84713dd04f04c1\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"bfefc790154098b8\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"fc1d6b52fc7559cb\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"8df756364e2b4d63\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"77bd6b6fd585fa0b\",\"/knowledge-medium/src/plugins/todo/index.js\":\"ea4b02debd3f6f33\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"194ee48b8ff6a308\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"12627d051000209d\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"4bcd71fcf7ec7b72\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"35b97020ca8e7043\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"cd57a75ba8a16650\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"37d56b15a6562bc4\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"e2865c84cb8e482f\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"71b62f04c8bf70a9\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"a1d77004d3665cbb\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"3d90a622d0389e87\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"b4ab1bd9eb7bab08\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"ee07bf5c9bad206b\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"83e8796f2447100d\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"de2b0a5227fda25c\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"eced0cdde5020e9a\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"51ab6c7a783448b0\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"e0a5982604781d04\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"147248b9214f142b\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"f7b0c94b340d7e6c\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"6642b8a33bd07421\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"55da1ff6be32e413\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"f204f888a9604d2e\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"a63c99ccebfaef28\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"8493e4beba4cc8f7\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"77491d6b4a4b5be1\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"2f04ec6718195ac3\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"653ce96f56856c86\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"6f889fc029a52c63\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"eaedd93a8f51bd6c\",\"/knowledge-medium/src/registerServiceWorker.js\":\"6f03c4b1a0d65137\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"4344656880c91e28\",\"/knowledge-medium/src/services/accountSession.js\":\"4e882cc44a04e8e5\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"629c774ccc9ed40b\",\"/knowledge-medium/src/services/authStorage.js\":\"cce4f6ed31929e44\",\"/knowledge-medium/src/services/powersync.js\":\"3368545eb0b22a52\",\"/knowledge-medium/src/services/supabase.js\":\"45419f5c2d3fab36\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"bcd402662e158aa5\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"181d64eb6ec8b5a9\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"a72ef343e162a2e1\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"3be51d65238eb459\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"38d2406ccd050d75\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"26467ae568ddf381\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"db43f628801d87ee\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"480459e56bc3a9f8\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"fee66474e6ee078f\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"9d144fca251b1c9e\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"c66aa09b6b61bde0\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"1a8f98dff25d0519\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"9fdf1dab433bf8c0\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"df7d3264571f0807\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"ab1b70fd4605ec34\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"c8c86f717741ceaa\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"316e856da31b15b3\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"b926276305733292\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"b4826f5301b8f7d0\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"b902ad6b3fa71bb9\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"68335becf0582c84\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"e3a2c633d14efbac\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"e43f4e18a39a3c26\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"d7bb1a3e8fd6717e\",\"/knowledge-medium/src/shortcuts/types.js\":\"39e332fff83a9bca\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"1797ee63ab922c16\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"a2c3981cb67a46c6\",\"/knowledge-medium/src/shortcuts/utils.js\":\"cedb43f1cd256cf4\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"41ead834f2056bb4\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"05394856b6abddbd\",\"/knowledge-medium/src/sync/byteTransform.js\":\"a8cf1d88a6d1d999\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"b3fdc5870a09f95c\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"ba69aeb201dda872\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"d4c947b19f700044\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"6756cd350c067934\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"59819c7dcdec76f6\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"f781cadc781a4582\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"076bd51c1226ece5\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"38ab9d6467bab685\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"b5a9883ab7bb21fe\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"74f6cbe618a8469b\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"54f3be867ab75c1f\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"8ac29983484d5982\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"3f0c15b84dd3395e\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"1a4ef1e70c32bbd7\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"ae51b01b3c85db79\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"b6fca6668b724646\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"9bbf84850e1e6516\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"9ded7367c54b06e8\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"deae0f2572f5a41d\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"285f224a67c166d3\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"f5f03719753841ba\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"8ee382fa802000d4\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"ddec00a72cbe61da\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"121ce07744acc189\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"88fc77213856a121\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"968b2299760f8d24\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"a3e1d69a8a286d48\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"6c363a804a4c0d89\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"e4459cfd3fefc6ab\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"68c232fc79fbb727\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"5d93c27e91f00f24\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"ca20f011cc781a11\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"25e30b2ee6294867\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"a5e43d86b08d1195\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"35ce2dbced60fdc0\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"759a9a54e0535cce\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"89ede9a5c72264d5\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"ae6c0ec16c86e529\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"c259d7bf07eda355\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"16db3a7d7abb86d4\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"6650e1f975526963\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"cb4c3a31259ccaac\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"05d061ec0e6c2699\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"25cc311f4c268817\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"ca070e767ea3ad51\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"84d96ea9df35a4e2\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"20b81530715ec09a\",\"/knowledge-medium/src/sync/transform.js\":\"f0518b365288aa22\",\"/knowledge-medium/src/themeBootDefaults.js\":\"0afd99ba82a0c04e\",\"/knowledge-medium/src/types.js\":\"c2d2d8c2740af2b4\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"487cfce41c48eb7e\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"43d61f22850cf47a\",\"/knowledge-medium/src/utils/array.js\":\"05e91b5423aca86a\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"06c7ea155621b166\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"03329790dc7ccd02\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"6b1dc2f5d6a6b78c\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"ba332225dbe60a5c\",\"/knowledge-medium/src/utils/callbackSet.js\":\"848e2124a1fdca49\",\"/knowledge-medium/src/utils/clientId.js\":\"0cf08df71c2c9641\",\"/knowledge-medium/src/utils/codemirror.js\":\"03eed06f1baafb79\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"6ce07142a5107961\",\"/knowledge-medium/src/utils/copy.js\":\"47c82f092742c635\",\"/knowledge-medium/src/utils/crc32.js\":\"f03d3aa036089ddc\",\"/knowledge-medium/src/utils/dailyPage.js\":\"59fa0115e0c00210\",\"/knowledge-medium/src/utils/dbForensics.js\":\"62da05bf1abe7be6\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"e48956199d9276bf\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"f5aade6a8ca58801\",\"/knowledge-medium/src/utils/dialogs.js\":\"56e08ab39bcaf657\",\"/knowledge-medium/src/utils/dom.js\":\"7ec48c5df02ac7e4\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"c97700c3f8827d4e\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"cd00a6a78da7f1a6\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"1591a79e7bbbbf5e\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"aa39135ae8ca3d00\",\"/knowledge-medium/src/utils/flipSlide.js\":\"31324bd693eb80ee\",\"/knowledge-medium/src/utils/fnv1a.js\":\"c02cd21bde86f84b\",\"/knowledge-medium/src/utils/formatBytes.js\":\"ca6adbd09ac9c214\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"384e5520faad3cc2\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"1d5455672561b0be\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"cf99c1dde8226bcb\",\"/knowledge-medium/src/utils/importFile.js\":\"8d0be6def909f69d\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"4e04c78b8c33b4aa\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"53942b99c5c680f5\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"b4e113b381b7627b\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"2fbab6323e5b0687\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"c53ba302e7e29007\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"1f88f046ef2ca17c\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"17d6c56dbfd3b38f\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"54e048838c43e08c\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"0fda7c5847a31bf0\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"8080550085d442cb\",\"/knowledge-medium/src/utils/markdownParser.js\":\"4983aa1931718414\",\"/knowledge-medium/src/utils/memoize.js\":\"1e97b41a1584a8d5\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"f6d0cdadfcdd34b9\",\"/knowledge-medium/src/utils/nameList.js\":\"b72b725ccf0cf0f5\",\"/knowledge-medium/src/utils/navigation.js\":\"a7a86fb957cc4d4a\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"5c5a5e2aa23926b4\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"533fb3ac92172424\",\"/knowledge-medium/src/utils/panelClearance.js\":\"3b6a938d7e5aaeaa\",\"/knowledge-medium/src/utils/panelHistory.js\":\"c3bfcd417c73876d\",\"/knowledge-medium/src/utils/panelLanes.js\":\"8305c76aa6f95d18\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"d14b3e71e37ef841\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"f64a39da51514342\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"8576423882fe2718\",\"/knowledge-medium/src/utils/platform.js\":\"18524aa86c76c155\",\"/knowledge-medium/src/utils/pluralize.js\":\"6e8cbeb577a75e65\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"3bb7e6660dacc054\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"7e92245f19ce90d1\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"dc08977965f96017\",\"/knowledge-medium/src/utils/react.js\":\"b516194b59ed2210\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"108da1b714d9bba0\",\"/knowledge-medium/src/utils/relativeDate.js\":\"10411e01fca32b74\",\"/knowledge-medium/src/utils/relativeTime.js\":\"6d5de9e3d3611d9f\",\"/knowledge-medium/src/utils/renderScope.js\":\"8b145dcd00355788\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"babc3f98d81ec599\",\"/knowledge-medium/src/utils/routing.js\":\"d7b23e8c3b012469\",\"/knowledge-medium/src/utils/safeMode.js\":\"74a42dcab456167c\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"aa1825aab03ab49c\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"357cdbef965530c8\",\"/knowledge-medium/src/utils/selection.js\":\"06c86a06a48290b4\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"edd525bab8965e45\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"c212188674b20b5d\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"da32783b438aa9b9\",\"/knowledge-medium/src/utils/state.js\":\"0202af715d82e580\",\"/knowledge-medium/src/utils/string.js\":\"3a5ddb588421d476\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"560c70e1adc8c718\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"1e8fe04072c4556c\",\"/knowledge-medium/src/utils/toast.js\":\"a863c2a31b15030b\",\"/knowledge-medium/src/utils/toggleStore.js\":\"bcb881d5dbaec3cd\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"8c5232126bc9dfb5\",\"/knowledge-medium/src/utils/userActivity.js\":\"d17b32297b029e36\",\"/knowledge-medium/src/utils/viewTransition.js\":\"56c846d859a63437\",\"/knowledge-medium/src/utils/viewport.js\":\"37240952c878c1cb\",\"/knowledge-medium/src/utils/webLock.js\":\"44883adeaf0d5994\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"be6602ff0352a8e7\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"3cbb8bdc4ac3de18\",\"/knowledge-medium/src/utils/zipArchive.js\":\"8a6d13e90fc8f9a6\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"3dabcdc343fffe24\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"afed7dd3d590fcbd\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"b096fe88c9871ef0\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"a88d5d93067ee88f\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"ff1fae5f548827e6\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"fd2ccd4d329637bf\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"08ce97a3b3e40498\",\"/knowledge-medium/src/vendor/react-dom.js\":\"5550c099990f924c\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"41a4eca31f7261aa\",\"/knowledge-medium/src/vendor/react.js\":\"872e4cd73b193784\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

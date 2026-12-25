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
		buildId: "d4e295db2b9c-a7d021a0",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"e6305bf2e65f8d29\",\"/knowledge-medium/index.html\":\"e6305bf2e65f8d29\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DX_71LgV.js\":\"a979c4dbb4b458d0\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"fa5b2f0a5a3cc300\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DqU_cWmN.js\":\"73796fd3f8bfba59\",\"/knowledge-medium/chunks/FacadeVFS-D3Vq5yNs.js\":\"dd3c8b7455058009\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-2dRqRRO-.js\":\"198af75d134162fc\",\"/knowledge-medium/chunks/MemoryVFS-Dw1Vcp9j.js\":\"1dd588620fffaa27\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CsozwQKS.js\":\"28dea8593d11153b\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DblQzXyU.js\":\"d48c108fd3481ebd\",\"/knowledge-medium/chunks/Preview-DGDO3pel.js\":\"a67172bc35121ee0\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-pBHihpzD.js\":\"838c747079b7ce84\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-DKIjV1FG.js\":\"6b9253544f20d51c\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-JoFljv-3.js\":\"a32479d63b3fe6f5\",\"/knowledge-medium/chunks/freezeExtensionImports-CEJhI91W.js\":\"e9632759fa55fb0a\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-5dt1AEMv.js\":\"fbf3cafde512425e\",\"/knowledge-medium/chunks/react-CeYbthy3.js\":\"010bae9ea8016adc\",\"/knowledge-medium/chunks/react-CxxMzNdf.js\":\"1ccaa8fc408c5b20\",\"/knowledge-medium/chunks/react-D6p-eif1.js\":\"5b088f43f6a0325b\",\"/knowledge-medium/chunks/react-DaiE1_cz.js\":\"1ba127233670191c\",\"/knowledge-medium/chunks/react-Dz8x9rSI.js\":\"204024a9fe3a6133\",\"/knowledge-medium/chunks/react-S-Sak47C.js\":\"328c30c22204153e\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-nT6Kvzmu.js\":\"bd227d5b42cbe062\",\"/knowledge-medium/chunks/react-dom-server.browser.production-DeXLNuPe.js\":\"49c1635782b5270f\",\"/knowledge-medium/chunks/react-dom-server.edge.production-B2zLk54k.js\":\"55a055c1faefb4d7\",\"/knowledge-medium/chunks/react-r0dkah9f.js\":\"7f571acd0cca6c4f\",\"/knowledge-medium/chunks/server.browser-C3aZepTb.js\":\"27fca1fe4315a473\",\"/knowledge-medium/chunks/textarea-3IkikqAz.js\":\"129e439486788dcf\",\"/knowledge-medium/chunks/ui-BJ-gBP9L.js\":\"07cedd6b89e10e16\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"878b23fe48aabeb2\",\"/knowledge-medium/src/appUpdate.js\":\"6290498b20f583ec\",\"/knowledge-medium/src/appVersion.js\":\"3dbd3573eb9c27d0\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"7509dc4e117edebe\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"5a8433ca63967e1b\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"199713cb0646208d\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"0bd0c744086a3c14\",\"/knowledge-medium/src/components/BlockComponent.js\":\"a7e90c58346cc40a\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"9e8b6b391610b624\",\"/knowledge-medium/src/components/BlockEditor.js\":\"e849f2adb4e52a91\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"132ebdadf548163d\",\"/knowledge-medium/src/components/BlockProperties.js\":\"4859ada020ef570f\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"7bae04174b964c9f\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"6a76f7cad2d0348b\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"68a429c248eedf50\",\"/knowledge-medium/src/components/DividerHandle.js\":\"a69a41bd2cf83c88\",\"/knowledge-medium/src/components/DraftEditor.js\":\"ebcdc8b12e3717ea\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"54b9dcc26f1f6006\",\"/knowledge-medium/src/components/GutterPill.js\":\"614a1131c8dd58d3\",\"/knowledge-medium/src/components/Header.js\":\"84b8c2bcc139154d\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"0f484f6865530eef\",\"/knowledge-medium/src/components/Login.js\":\"07839ac1d936520d\",\"/knowledge-medium/src/components/SourceReview.js\":\"69e5fdcc7fa32d8b\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"854ed23250e15837\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"e9c470cd34379683\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"b197cb59a70f306d\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"7a9f9aac97440148\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f79a417def5bcc9a\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"345d17822a01e4e8\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"e4a398ef13760b09\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"eb4576c73142eed0\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"e5b703918f6e7931\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"31458440c293429f\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"a4b522f87cf3d6ed\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"44eeeb1915253b5f\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"f6ba6be3d7db0e42\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"812efbec1ed253f3\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"576f2e9c67fbc19d\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"d808c2eda3d91499\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"fc1e3120fbe98250\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"078f4fe350060dfb\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"a1bd4f62fd9545c2\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"f57cc721b4cbef72\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"8a6704d44f05e8a0\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"7068262457751cbe\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"d99536c25f617bdb\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"c1890b819af74a55\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"f49ea65e34f65caf\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"4d6bebc1d8d43236\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"302bd88d12c30b30\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"b18b062186ed2d05\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"8eb3460da26c1207\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"5f7588280d14b388\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"a585202e5117352c\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"b6f6211d04141265\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"891ccac253da94ed\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"7681e7120648de31\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"b972475bd2c8d766\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"ddd31c5e79bd7f6c\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"66ef6e641b914502\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"44e681a03116da3b\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"139075345a8ea900\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"0431d20a90effbab\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"5c48de9b70353fbe\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"b957fcae79e03bfc\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"a3bd04101ec7e305\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"9d0d838128216954\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"edb59e42233bfdbf\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"ec53f9808b5894b1\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"436de04bd8a9c958\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"1a5a4a2862c0cc87\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"58871d88daf66997\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"d1d03ae93f525239\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"76abc5e57fa86ee0\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"559654b76d7bbe4c\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"349efc2d8148fdd1\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"ee329ec4a2e25efc\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"1dc018614e1807cc\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"f5d2247ef3e09521\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"b15a27747202a868\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"0552dfc367edc554\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"b3097c455a5975cd\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"0f04fbd28881d129\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"3fd9129cbd19dc48\",\"/knowledge-medium/src/components/ui/button.js\":\"68dc6934b70e6a01\",\"/knowledge-medium/src/components/ui/card.js\":\"d720ccbe133d3dfb\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"beed13d700fd0bd0\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"d68966e14be61dad\",\"/knowledge-medium/src/components/ui/command.js\":\"03c1a82ab522ed33\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"d15b17cf48560613\",\"/knowledge-medium/src/components/ui/dialog.js\":\"feaa85dff3ef3198\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"2cc995318770204e\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"1f7a4b4f363b8598\",\"/knowledge-medium/src/components/ui/index.js\":\"a327deeb3d2aaac1\",\"/knowledge-medium/src/components/ui/input.js\":\"4229fcfb799c8f85\",\"/knowledge-medium/src/components/ui/kbd.js\":\"26195e154ed891a8\",\"/knowledge-medium/src/components/ui/label.js\":\"7df158b27a892c2d\",\"/knowledge-medium/src/components/ui/textarea.js\":\"43edca0e86d4db69\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"aa5e239feaeb00f6\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"b6ab98df4ae68a67\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"11513dc1dcd3d62e\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"3c477bc07b8a9b61\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"54c6d81ff2d89096\",\"/knowledge-medium/src/components/util/error.js\":\"6a943bf09e5654e2\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"4889328333a0fba6\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"98eac75f04e89474\",\"/knowledge-medium/src/components/util/suspense.js\":\"97660bbac2d3bfd5\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"dc24abe37e9d57fb\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"c4b318ef2a4c57b2\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"4d1ee3614bf44776\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"fa24cce98193b8d1\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"52ac737f5e181e79\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"b3cba68373817a8f\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"d45bf53edea15242\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"e6e528c1be2895a0\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"18147ac1d0880428\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"0d992bbda9895591\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"8124fb00b02a3225\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"21957038fd50c1d4\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a7c6ff4ce6669e2d\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"117c5628cfe90d17\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"bcf6bf2d1149d0f4\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"1d8f0b25016be1e9\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"3a97ba66619f4f23\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"9f193ca9c04e770b\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"0dedd03867b56737\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"e8101ba1d71056b2\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"e17d7c4ed8538c28\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"7b92282fca3580d9\",\"/knowledge-medium/src/context/block.js\":\"c77858edc9f26cc5\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"1823c2a494c88631\",\"/knowledge-medium/src/context/panelControls.js\":\"d6afe3175bfbb161\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"da7f6fb106a2a07c\",\"/knowledge-medium/src/context/repo.js\":\"805c5be34d26fad3\",\"/knowledge-medium/src/data/aliasClaim.js\":\"57e8990f24b4d5b8\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"0c34fa19d4616e4c\",\"/knowledge-medium/src/data/api/blockData.js\":\"b3806312e7408442\",\"/knowledge-medium/src/data/api/blockType.js\":\"64022590c2ce9125\",\"/knowledge-medium/src/data/api/changeScope.js\":\"4580666e315a5b8c\",\"/knowledge-medium/src/data/api/codecs.js\":\"48e4365c8a37ab3a\",\"/knowledge-medium/src/data/api/derivedData.js\":\"205fd2430ef9be4c\",\"/knowledge-medium/src/data/api/errors.js\":\"30aad78ba518b6e5\",\"/knowledge-medium/src/data/api/events.js\":\"c7a58562071506f8\",\"/knowledge-medium/src/data/api/handle.js\":\"2006a1ffdc1dd39a\",\"/knowledge-medium/src/data/api/index.js\":\"a89d8f28e0620ae4\",\"/knowledge-medium/src/data/api/mutator.js\":\"97aa99b37e615498\",\"/knowledge-medium/src/data/api/processor.js\":\"4c1447f9c98ed967\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"3401583b1f515a89\",\"/knowledge-medium/src/data/api/query.js\":\"1222856350c7a64a\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"7b5c2a3793ad5b23\",\"/knowledge-medium/src/data/api/schema.js\":\"2006a1ffdc1dd39a\",\"/knowledge-medium/src/data/api/tx.js\":\"2006a1ffdc1dd39a\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"e768596dfc13cd9f\",\"/knowledge-medium/src/data/api/user.js\":\"8bf7042876397d03\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"0d3570cb86afbe17\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"bc5770354d0b847e\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"49df9dc72bb5ab38\",\"/knowledge-medium/src/data/block.js\":\"68f93a4ea604f9cd\",\"/knowledge-medium/src/data/blockCache.js\":\"427c4cb5a5f7ce02\",\"/knowledge-medium/src/data/blockId.js\":\"08089b2ab79df139\",\"/knowledge-medium/src/data/blockLiveness.js\":\"27dac45807a273fe\",\"/knowledge-medium/src/data/blockMerge.js\":\"f3856d628b21471d\",\"/knowledge-medium/src/data/blockSchema.js\":\"3fc8f349b3ad4bd2\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"42b65eaadb911402\",\"/knowledge-medium/src/data/blockTypes.js\":\"4afba602f1c454a3\",\"/knowledge-medium/src/data/childrenView.js\":\"1c1809cf58f4b2bc\",\"/knowledge-medium/src/data/clientContext.js\":\"cc8b5254f35c9401\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"743474b90003d6db\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"89b3206565a1cbfb\",\"/knowledge-medium/src/data/derivedIds.js\":\"332795d31bded908\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"42c5f88f403fd247\",\"/knowledge-medium/src/data/facetBridge.js\":\"f518de3508cf60ed\",\"/knowledge-medium/src/data/facets.js\":\"fb8e0880187ad3e6\",\"/knowledge-medium/src/data/globalState.js\":\"3ef9551fca867dc1\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"131ecbc2a1003cbb\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"71a7e38346d3ae16\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"238135523089b781\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"84f883969647e9ef\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"a9a338e1bee7ad8c\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"e87c43ff13a95648\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"c7092f16c3da1f22\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"031a7fef1a182382\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"f6e39fa7b26774aa\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"b22cec1cb18b01ac\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"18f05305789716c5\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"bd53d7c7a8771c8f\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"bf83b2a5eae6956e\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"4b53f7218422ac6c\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"9f09fe3888f711f8\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"50df5baa4dcbf06e\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"2e79b8f65ee99433\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"da9a48b8eb80de56\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"dccccd4f543576f8\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"f355bcf2f5476495\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"cf8303ae85275266\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"485a12e27e1c2b87\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"f4f66a2bf9e49345\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"fc268f6c532746e1\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"5cffc3ef2c2841ae\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"5f1004c6d3e476a6\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"9d479b088815994d\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"d279756ecc79594f\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"8d7d7fdd3aa100d7\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"8794f91ee0270849\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"87ddeb72e8a3d82c\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"7efb46a11bfa9918\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"01ca0a428a927702\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"08d17500470481b1\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"18b7ebabce9d7088\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"7e7a0905e602f70b\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"61f5417d4c33e590\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"07f581059a388a70\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"fc8544ca3b419f46\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"eb5dce37cdfe5fa1\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"95c660455f5a416b\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"4d35d5d890831ae3\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"9b7e0719c10f67a9\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"3768547c0062adac\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"4a712dfb3b5905b7\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"9a90e8158136118b\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"5770476746172183\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"343352f10504e80c\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"cb343f4f6ccdc9ff\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"fc81953d770ae219\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"c3df6610e4853d9f\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"39d5e64cdca7aa56\",\"/knowledge-medium/src/data/invalidation.js\":\"775eb15b8f55420d\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"3bb0196d36d7b22d\",\"/knowledge-medium/src/data/kernelPage.js\":\"86a7980639683e06\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"4a75f56743fc156e\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"0bbd9e09a4c1f0d7\",\"/knowledge-medium/src/data/localDbStorage.js\":\"fb821b9649b7a3cc\",\"/knowledge-medium/src/data/localDbVfs.js\":\"8091ab2d3bd7ae85\",\"/knowledge-medium/src/data/localSchema.js\":\"d4125fef263f2c92\",\"/knowledge-medium/src/data/maintenance.js\":\"a2934b5287e4af03\",\"/knowledge-medium/src/data/mergeProperties.js\":\"45a54612d51640ff\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"cd26b32e52a7baae\",\"/knowledge-medium/src/data/migrationsPage.js\":\"6eb72e7861758e95\",\"/knowledge-medium/src/data/mutators.js\":\"adde71809243a44f\",\"/knowledge-medium/src/data/openEditorState.js\":\"49aba5913933934e\",\"/knowledge-medium/src/data/orderKey.js\":\"1643ff5b6606120a\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"47f046330d4d4796\",\"/knowledge-medium/src/data/outlineSurface.js\":\"b9c987cb7210c8c0\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"8d1e96cb87ec28aa\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"a037403a2491067c\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"4022a715f3f3a747\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"725094e68ba0c30f\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"ce633a5df854df06\",\"/knowledge-medium/src/data/properties.js\":\"645a939ef4ea8409\",\"/knowledge-medium/src/data/propertiesPage.js\":\"409ca5c4b58fcc89\",\"/knowledge-medium/src/data/propertyChildren.js\":\"0049e1c778aeb598\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"7003f881f57ba566\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"44cddaf15be29a89\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"44cdda95d958e917\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"17ea16fca212bd50\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"af852e6d7b4f7fa4\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"fba5f3e374b0c0be\",\"/knowledge-medium/src/data/propertySeeds.js\":\"bc6b289ba9cdff43\",\"/knowledge-medium/src/data/recentsPage.js\":\"48ce6e9f2c6bb90d\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"4a70eb192a6a6bf0\",\"/knowledge-medium/src/data/referenceBlock.js\":\"51af5a804ab8e0aa\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"2b66e376020aa215\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"e12f391bbc4cff98\",\"/knowledge-medium/src/data/repo.js\":\"2b4597c9827d380d\",\"/knowledge-medium/src/data/repoProvider.js\":\"8a1f5950db66d360\",\"/knowledge-medium/src/data/rowProperty.js\":\"982211f8c41d297c\",\"/knowledge-medium/src/data/searchFilter.js\":\"28c0594f079f2c0e\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"66c2f941d358a6f7\",\"/knowledge-medium/src/data/stateBlocks.js\":\"a2db2c706e4b1102\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"25883d8ea86567ab\",\"/knowledge-medium/src/data/structuralInsert.js\":\"0b41ed8bddcb6125\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"73fbfb00bba80366\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"0760ab6995a7f4f3\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"338432fc206315ba\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"7d889f0b10952f71\",\"/knowledge-medium/src/data/targets.js\":\"626230e01a4ba3d8\",\"/knowledge-medium/src/data/typeColors.js\":\"286d394e543593a0\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"bf9cc27b706bbf5e\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"b79bfda975a85557\",\"/knowledge-medium/src/data/typeExtraction.js\":\"11eb3a80ce4e401c\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"447b3b701a649406\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"342c449279be3bc2\",\"/knowledge-medium/src/data/typeSeeds.js\":\"b3de95a532de6424\",\"/knowledge-medium/src/data/typeTagger.js\":\"a4ee558354fd3c3a\",\"/knowledge-medium/src/data/typedRecords.js\":\"fa7ab02d8ce06ae1\",\"/knowledge-medium/src/data/typesPage.js\":\"d5cb723cc1919a36\",\"/knowledge-medium/src/data/userPrefs.js\":\"09edb480508c9707\",\"/knowledge-medium/src/data/userSchemasService.js\":\"e7f1c98ff8203642\",\"/knowledge-medium/src/data/userTypesService.js\":\"4571e7dd8d799595\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"47270131c8bb04c6\",\"/knowledge-medium/src/data/visibleChildren.js\":\"ec3c41af388c4142\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"2d713fa96713377a\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"f8d4af50dfdf37b0\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"c3bc977c18cb6d76\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"36b09b73a9dd94d1\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"dcb2cee6fd88eeaf\",\"/knowledge-medium/src/data/workspaces.js\":\"bc4e849f395aa97d\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"aab7d96993d71595\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"ecbff5109fd6d6bd\",\"/knowledge-medium/src/editor/atTrigger.js\":\"4fa453541afc45a7\",\"/knowledge-medium/src/editor/autocomplete.js\":\"6a0a97d2fa65eb10\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"32dff0726f3eadbd\",\"/knowledge-medium/src/editor/contentFlush.js\":\"1921209bbe2f0b7d\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"19c214c6a107d00b\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"5d256f6973520bae\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"8e89dba51e916148\",\"/knowledge-medium/src/editor/insertImage.js\":\"b56713d5ef2984fb\",\"/knowledge-medium/src/editor/openReference.js\":\"74792a13fe1feda3\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"75f7f5a61b76a5b3\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"2b4ecf7cd1e41eb7\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"59a09f0a4ebe3a8b\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"78d311612cbdc9ab\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"2757635a445de01f\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"43175beec6ca3a12\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"1fab2e9eb70fe772\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"4368bf251d46c0a9\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"4de2de91ac8b75c9\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"f87256662dbec4d4\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"e5d3c9ec528229e9\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"df9b61d6812b4d42\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"17f5d3b549e3967c\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"7bb181b0bf8ef2ab\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"ee1e3be2b82974e3\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"ab3c01dc6a8dfa8e\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"97e87058e9a9c177\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"d9ba1cdf47b66f4b\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"76e26a5893bb24ed\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"8c2b7c89ea7f424e\",\"/knowledge-medium/src/extensions/core.js\":\"da2f35110ea856b1\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"b72a63275babaf0f\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"36b06a238a8a7819\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"983effa8d06de0f6\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"13c0b865bfac1299\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"0aff18dc604970a9\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"7d6e6a2a3b352521\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"36d3e68c87b4b230\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"58ab233999c0dd5c\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"213284fd44d7be35\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"ec08c59fadbd4e7f\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"90ce2f3a9e5ed71e\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"feaca4af6b4881e1\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"4e284a9141f8b7ba\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"77dad42c957b0ebd\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"29095000876419ba\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"786ffb48b7694263\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"b8d277890b605450\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"3f4843cae5fb2bcf\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"894feffd7a1961fc\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"f48e668fa25f79e7\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"39e8c4565a714ea4\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"dc1786ba917a2cee\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"40d9bd52b0a259b2\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"ffdc319ec771d9ed\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"4953c615074ee537\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"54518d7eb106074f\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"c60d65c6145c060d\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"fb3231b9e1b1b373\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"e19a949b65f7c044\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"7e56b1eb59248225\",\"/knowledge-medium/src/facets/facet.js\":\"5e705fcef0d9f10f\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"9e46a0eb4bc893a6\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"e96eec0e9ae11cce\",\"/knowledge-medium/src/facets/togglable.js\":\"9e6e3c3f4f939323\",\"/knowledge-medium/src/facets/variantFacet.js\":\"df5691b4b5722df5\",\"/knowledge-medium/src/facets/verbFacet.js\":\"52159e4d99473321\",\"/knowledge-medium/src/hooks/block.js\":\"78d9e7ce74af1808\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"223475f726ec2f53\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"811ffb5094076a40\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"8abe9b3b9952da8a\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"92ef4edd9ac28a4e\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"4c217490fa75408c\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"e3ff042403998713\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"79f737a1636bb77e\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"bd01cc86a29b98e0\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"f86470e92a2290bf\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"c36c071c9f405ee5\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"d29c961cb0d6d9ec\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"7d566297d999151f\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"9be6cd58a3e40e41\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"80fda500e888b320\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"b8cbe7f93bb873fc\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"b8d2249ce275833b\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"7dfb51e96740fa1b\",\"/knowledge-medium/src/lib/utils.js\":\"21ee82b9b2a81ac0\",\"/knowledge-medium/src/main.js\":\"9ccf0de3bbbabc8b\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"0c5b5f0e2e93a9b1\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"3a61813874ef3ec5\",\"/knowledge-medium/src/markdown/context.js\":\"5c61a6b56354355d\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"dc4fe5c6c46d27f5\",\"/knowledge-medium/src/markdown/extensions.js\":\"2ba1e077c75d7ede\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"c242aa74b78f4edd\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"4d210fae45bd0b1c\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"ba2ec3c936f95441\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"311ea9896df7a3af\",\"/knowledge-medium/src/minimal-editor.js\":\"9350c8b58492e86c\",\"/knowledge-medium/src/paste/armedCut.js\":\"0964dcdcbf1cb751\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"f2111e8b08967f19\",\"/knowledge-medium/src/paste/clipboard.js\":\"9de9e34a42a0a4da\",\"/knowledge-medium/src/paste/decision.js\":\"f5e182d6b609774c\",\"/knowledge-medium/src/paste/operations.js\":\"b1fc0fa386853257\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"d5686de8fee5c17f\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"bbee7d4150186d6d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"3b072a69ce723153\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"65b1b24a895a37fb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"8c48bb4f1fb2b3d6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"80ec1bec52d1b36f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"a89f388259d523fd\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"6c9376a3b0540623\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"22b5e286f858d0ea\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"0593ddbc25bd0779\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"218ab212b1fece0d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"48b12f6327eab1a1\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"9685560006ce974a\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"14e2379dadde6f82\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"3f2d31d8edc5dc3c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9c6a8e7465c2de3a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"43cd4c838aaa024d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"46d8969b039d1ebe\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"553c05737dac9f2f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"f5bc4cf4fcde67c1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"5ff0fe8388bed97a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"f4049e0245b5ea59\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"4adbc3b5b9680cc3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"696a19aba45db1f7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"a23ac45e4d9b0add\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"92d056e32518711d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"85835bd3e31d3c61\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"ea337b5e8bcf6fd1\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"27b5cc56c59a79cd\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"9642cdde98d12fcf\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"daaed2c05b7c62f5\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"4550bc55303d03fc\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"40385c4f0a0151e1\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"10c4e761c1e1e53b\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"df0aadf1f8c0720c\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"8c73bd5334f903c3\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"f120be212efd68c9\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"2aad8159146dd2ae\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"7bee54a788457fe9\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"8ea609509348a7d2\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"44f40f7ef7417b94\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"f47c84c24fd65c6e\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"d93877134139c29f\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"78e679ae81430646\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"29c4c87817225dcc\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"398a52bd88781767\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"6bee83f5e1c790e4\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"cbc941df63e859af\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"f38cbe7491243599\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"b1ff821833979a6c\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"d4c832d21fdad001\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"256b655c38b33d89\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"9d0c1905f93a94ad\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"b85170a8504177be\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"9515586f8df7ba49\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"ca1ecd3b60aebe1c\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"43d4a46d424b2853\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"fadcd63491b41f2a\",\"/knowledge-medium/src/plugins/alias/index.js\":\"94ca2643e58ea0a9\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"b313ffbcc59651ba\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"d8d94fae03f39de9\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"d6f49829ed72ca52\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"ec43cfaa3bda92b7\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"f758fafad815d272\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"0bd44b0d8f9a202b\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"6ea420a8ae381beb\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"1e77a976ceca28b4\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"fa87af799f705b54\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"b12613faf45ff291\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"4e066e1c783e1c79\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"eae7d59624a7b544\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"ab995ca7fd36f468\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"de5b868a154a2bbc\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"64e9af5c6dc91533\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"e74f8e1694215b5a\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"c05d06fbca513d81\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"74a4fae4c15badc8\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"7e85ff3d85eab384\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"dbb964c08e9f7cd5\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"33f44ec1e8d29a6e\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"b20a7c0535e3a11a\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"ec678d0462713e06\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"60e786986f119790\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"27d6ad9ae8a5ab44\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"73e9ba1acba25f57\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"555447bcad74d355\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"9b3a02f27613d02c\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"4fdcd4bc062ba45e\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"f738163bcf56906a\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"84ff6cfd212119b5\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"0fbfc5bda5fb82cd\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"b9e655587ff76091\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"f07c9cbef2f2cab9\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"2798b382b01e3017\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"fcce7af8eee662cb\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"21e7ccb33d8b8480\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"15cb51ccf67141d0\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"60e5e6c7f744b375\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"3affe5dc0e0b25fe\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"c13d4686b9f9232a\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"d9c3ccdadf976d0d\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"5891e5fe54c41100\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"7dc700b2166303f9\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"0c47c448cee6eee6\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"c1f8aeba7352aa6c\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"e71a9170140fd2d0\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"6444452faf974e3e\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"cfb1a7e044d2a577\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"0e1c8952cdcddba3\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"87095459139f5158\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"341ccbde137e038e\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"16cc41bec84f55f3\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"a14ffbb1716a6602\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"4b2ef67b02dfc18d\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"44ea8341fec82b00\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"2e6165b06322ec8f\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"cb93f734ca94ee7d\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"d6a70ae40744a2dd\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"39b039dcf3dac0ee\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"cf17be3ae78463de\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"71ece8cad4d06245\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"c302e937a67f96e1\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"fb835abfec7509ad\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"855cf172908362ae\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"6f0f0b128bfbac3e\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"5e1dd7ff8f761779\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"2855b6669b0cc09e\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"588ff04d39199b89\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"34ccb5759f1280d9\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"3d2a7a17410c2c72\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"402b6e9bd0b9f986\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"89f1159ac53f76ed\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"bee8a7e839c3e6d2\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"dee13ed3b010438f\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"2fb36cfedb955a4d\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"fb19d9721d132c98\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"515346bb9d615a2c\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"3eb97387a482acb7\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"abd141042ecd9b19\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"304bf5026502eec6\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"d273193a6401a2c7\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"9cfd96d2c4f2db3e\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"2b51ec078bc72286\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"7745ac23fc41a55f\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"df28aa41e1ac7162\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"7b57a079f5d15453\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"bf39113b1fe44013\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"28efa5b9e5fcb79e\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"b4326fba06355aa3\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"23dd8ecbdfd75689\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"a9027ef33c0dceee\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"a68540f45ab93aae\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"6705ff522b24e4ea\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"7d60b97202770a90\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"0d42846fd13eb6da\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"deb75f118fda057f\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"22b65dcd4f635a3b\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"56b6824afc33eb4c\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"66d255f0054846ab\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"5ceae1b9ec004b73\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"497d7e8cbe586b91\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"7f0a5a9937b63586\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"6390711982f0ff2b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"ed0357db2c5f6ce6\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"fc9cf8999da70d3d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"debc80b311f800f2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"ab4d353893a78df8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"c85715a27fec3c14\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"4237e20dc21d71e7\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"823c977918a4cc7e\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"898b27259e4d357f\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"1b6513575cfaf13d\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"6dc4001d729491c2\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"448c89430af24f97\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"8ed986ffa62375fa\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"e61703f959549cc6\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"a298ed89b21eafb3\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"2e9ce415231b604f\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"1f9ee3c34710f9e6\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"bb585e4d81ec8a5a\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"0f53173291c4a3e7\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"8cabef0ba7d5717b\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"17ad299ee79ec921\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"a0e0c0819dcfc5b9\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"ac05ad0bf85c3174\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"a371a2b61b37b226\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"61ddda2afb377a6a\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"15dcfda3bb7c5ddf\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"8ea6fb43b16798f6\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"6633a40c9f78524b\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"35f5573682a053bf\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"df6321776d139358\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"99778da90d408232\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"e519151be724757d\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"a344031b144ee1cf\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"f57d9bfc39f997cc\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"94503be9fb3984cb\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"d95862fcb2f19061\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"5eed45f83589c610\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"cc9e73761c7b62b9\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"602f156c1e5c2d44\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"c8583d401e75c866\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"21b2d8262aed097f\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"ab59dee3fdc0c5e3\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"46bc80a356c1c9a6\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"91ca947bd15d8c22\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"0da8e740613d6349\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"a1e650d3b136af2c\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"a383cc9405ef7caa\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"11fd6e4a6c2df99e\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"c8d4e814a3c4fb5f\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"74884fbe00074ca5\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"fcaf4a35850074df\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"011187d012782a52\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"ec2f260e26022796\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"465e0fbe62f51901\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"7859668c76ea4f19\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"28e5bf6c1256b0c7\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"07e91646c1654fe5\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"0f20c66a893d20fb\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"cc6ed9e9ac76f13c\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"2d0e742713ce350b\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"dcd6b3c8c887410c\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"269dd32a1590e457\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"c1df73c92ea61259\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"c9e6a883030cfa19\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"ee46a27e59272205\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"2608a20712b2cd65\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"5624db2fc3dd58c7\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"42347aceb387374b\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"f5e778fd6ce462de\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"cfa9a746bb398042\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"0f7b0808feccc679\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"06798a76e9bf4d1c\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"bb7a7fb20951beac\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"66be7c2801a099a3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"e1dff1b15c00e2bf\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"3e6afcc409fb5b27\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"2318369036827bc2\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"1cecc28276ca1ca6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"04e29bab4ac42f73\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"eba29448991bff87\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"8ea1850a24c09d16\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e457f7949c06329a\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"fdaa37adc71aed5f\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"1d76a6b239d8a154\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"c4fb267bb442db8b\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"3b2f62074f610c61\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"f41f24533c734178\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"ac6df763752a7637\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"1f50c7a30538013c\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"6909eb25bd2a54f2\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"7eca34bc494799af\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"cfac3b3a1505784c\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"07431f366b4b6660\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"5d780a8145ae9a34\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"40a440cd9c38a2cd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"ed5ebca7388eadbf\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"8c3db188492387d9\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"c32c018b78ddc5cd\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"32ec61252724a6d9\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"d25b8368c91028d8\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"f7c9bf41a257ce7c\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"8c9c61e6d54e61c0\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"6390eb4c21b3a71a\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"b996cebcebbe60ce\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"7997860bf5870fef\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"053686ed012af9f6\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"0cb05f82d7b9ade9\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"b986878225deda87\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"055a9d8fa049615d\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"7c9de68aa7a77b26\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"ceca709bdf758331\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"6bd630582834bc40\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"dcbc24b64abbdb2f\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"40a28339cb42d2eb\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"2036c8f4253fad15\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"d81f52b337fb4db2\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"ea53aa7764e915ed\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"3c8a77a2e25c79f6\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"b455e0cbd4eceaae\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"c6b6f351b1f066b4\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"7be8395989221003\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"e3844ab3ef0de890\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"cbb62150cc451195\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"3ef97bb977f6e13f\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"6930defdbc393fec\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"d0a7509760577e60\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"31f5f4cd34d23cd0\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"c1b6514edbd33b35\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"67dba92837427cfb\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"d5ffe941b56e6b70\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"dfa6d050c7690a8c\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"1ee2a585c767d95d\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"fa882e9d71c5caa3\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"33b8c84d5bafc825\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"e60414f9ab63603e\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"0d744fe76dc70fa5\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"7e948da91b7ab064\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"8cd6430e87a5e4d7\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"fd084fba0aa59fa4\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"b06dcf7bcc4b9bf6\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"9eb896ecef21d4eb\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"9bb9782c4c718d33\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"6d73351d6683c751\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"40b7936f519863e5\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"6616c3ab5391f691\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"b29e500e3bef5a48\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"ceb3e769b77c1db2\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"d0f738a364d9582e\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"fe4de49bcf692e59\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"ef5fad167b399fdc\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"edcc6e5f6df73b09\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"98d8d5a67614e480\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"79d3304ed0911a3b\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"0b4cfbdec969336d\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"275ca062bf5004fb\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"b2871e483b4ce76c\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"6543d21c1eb8dbad\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"bf632bff26d4479d\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"ebc8380339072469\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"5bbb0445c561cbd9\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"00e887f8a0ceea57\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"913415c947905ae4\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"278a7de6d5644bd4\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"e4c068d452ffed19\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"1b4021f5b8f39cb4\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"45497dea874bd7c3\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"eeebb4c703322ce9\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"cd0390793ed3ee25\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"039ec12bcc8a264f\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"8d98acebf3a28a28\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"adbdc30a9ee2f506\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"f6223d008d959f8e\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"7d10e1b85a7a0cc6\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"ffed7646980ad15e\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"a0f444d085b12679\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"87d1af645496b73d\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"ecdec76ac2d8751a\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"ce1474f8e23bb37c\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"93ef077091c8eb21\",\"/knowledge-medium/src/plugins/geo/index.js\":\"9b679ed59a96aa36\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"63b0d2c77c433c1e\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"0699fa5a09b37fae\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"5935764d33259d14\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"082e506ac3113fff\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"273dd303675fab19\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"f69b73f4eedd17ef\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"226bab36ee6a1222\",\"/knowledge-medium/src/plugins/geo/query.js\":\"4ba27989950e6b00\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"1014ea45295dcf67\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"023618dc8d3251f7\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"cac3d7f71667ca59\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"203a68020e1534a4\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"f872cfa0714a7426\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"c99bf012596e3a2e\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"85d63ab6eb65f63f\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"134ce7289b7e3efc\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"6a9c03d216eded2f\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"6c9dee1c51abe420\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"027dc3befce1cc76\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"39da86117d39461e\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"dd0985cc5177b8e6\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"e0190faac7727e17\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"996e28428fc7b5c3\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"2024a75b6c30a005\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"518ff157728a2326\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"8a2e988104a71c63\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"1336c4abbd5c8b31\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"00682c14568b915d\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"98f2ebf9053dcb3a\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"7edb6ee2a1b919be\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"682ea37048d8bc98\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"a91016c995b278be\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"b569c1e7c5dc7321\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"398255c82289b517\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"865ecc485867d089\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"bce7b1a81f6f7331\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"17efb28bc8ec4fef\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"ae8b4502621368bd\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"10ab3f980ac3ed0a\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"715007e90535ce5c\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"84298aeb0459fe0d\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"d150f554991f0c10\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"919f427eb9d0789c\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"15900044accd16ef\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"32582ae2480ee5ea\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"8a725420c061e0ed\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"9eba2557dd9e0b97\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"74cd01a0f67c6428\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"4c4b03f99e803cf3\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"ed118fa84aaeec75\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"bfa34a40556bd6e0\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"4c0ef0a26925f1be\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"d94505882feb5867\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"90beb7b0d71d0049\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"e9b0be80c86957aa\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"5dc4bfa69d0f250b\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"4565bbc684a47def\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"9b089675775cc467\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"07a1d4ac2b5f081a\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"5c00ddd068dcca13\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"9051d03f84825a2b\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"f62f4bf138c6b675\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"0058c4c7b22934cc\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"f83d2783a52c27b1\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"c4c19807dd6ae279\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"2674ebaa59a47499\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"aecb791ff016667f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"9deee1a8b0f6af9a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"c3799fa76262a223\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"6dc06de37040d130\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"00b1d6fa6edc4314\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"94c0759476913afa\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"35662ebfd6164e13\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"36e372512b9a5cf2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"63b24894c575fe5f\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"541af5af24fda656\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"9c6e415e4b1d9bf8\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"41fe6e0a47044606\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"f949cf1cb7913cba\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"ead6cc4b71dfd1cc\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"f5cd2441af213031\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"1447ec873adea6dd\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"964aba900bbf2464\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"f50ab2a8e093e07c\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"e1dc1dce4bde7c6d\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"aef37b17f5ce2da2\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"14b58d8825153ff8\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"a13e79e5a9bad7a4\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"f4b08d9842a9ecf9\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"11cdaebd5ba35380\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"33ba5d8f3f63bdcc\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"eba5fe17009dc3d9\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"d898813ee6cb4f9c\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"326f424fb5323a3d\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"68897b7558406c9e\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"69446f93ccb530e7\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"383b78f1dbed32ad\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"e9d7a5590a0c5a1b\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"fe91544245ba432a\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"f2d48b79854cdbaf\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"45fec9686bed6fbe\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"998ae62d0f61fc23\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7ab0cf490486e130\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"b2e666f55ea6d064\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"a6f892821ab71b17\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"346d93a1dd73294b\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"328cbcf45a32840b\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"62a9367fab164ceb\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"4fa83463df932fb7\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"cc4094f0d46e31fc\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"0b6c2193d564f149\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"99294cb4ac981e47\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"600a9de66adfeea9\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"f6cffa9a3dd21ea7\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"9e07c1e2967ac630\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"396f5365286432a8\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"b41e4a193f0aa5fe\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"66cd942875502e75\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"6ec30af0610b5862\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"baca697788c82799\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"bd64b505cb5dec1f\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"f8f28e6929e52c1f\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"eab30939c6f611d6\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"d786d1a889f8cff7\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"d74a9adb2076c60a\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"abe8d749bb731658\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"1d32476886c9ce67\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"94f81e3706d40fc1\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"ed52c69a8404190f\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"fce83eff27a18380\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"2bd0a20c77182886\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"ca54204655f6f00f\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"d3318f31721e2057\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"0db4725e5c19a5c3\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"900e491f962dd20c\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"b8e5ebcb1686b1b4\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"fb418a4536441c24\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"0aaf55490df4636c\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"7a5b2532aaad6575\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"c2a78445dbfd6d9d\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"ccc2c551735a14c3\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"f287b4f2d49127e4\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"e206a306cf4dbfa0\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"2272417d27f46f4c\",\"/knowledge-medium/src/plugins/recents/index.js\":\"4371f27377adcac0\",\"/knowledge-medium/src/plugins/recents/target.js\":\"b296446fb065dc7b\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"0e91c440d5aebd95\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"501e3cb548667cd9\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"c6f2619e58cca716\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"303260082ff9c728\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"cf1e68547f50f7c7\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"f0d7753675eb4526\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"262844159a0232e0\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"86c54b7db9b0c121\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"e6b2777d3d7407c9\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"57d6af197d51baca\",\"/knowledge-medium/src/plugins/references/index.js\":\"f179e761431b00a6\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"44676f45f24239e9\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"71da45549153738c\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"2dc602f99fc76294\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"76c371900be2620a\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"7ea9c51df4daf5c4\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"dc0a6dbe71f2a2e5\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"283ce3b65f9b2aa3\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"08124d6719e3bb60\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"c3b31aba3ce660d6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"682b7bcaa32568bb\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"76e7dfa42d99b800\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"19d60e2d069cd702\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"9ca96348b73b7441\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"633ba6858c0af392\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"d1000b44b08707f3\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"3448b5728ad131a8\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"62e6bae086981747\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"9b28fc278e8284b5\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"9a0f2e7bff27463c\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"7fc95be7e8353913\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"c797c2f3dfebdfb0\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"a22756707e528233\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"3fad17e1a1fd0f1a\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"0a39b62e9807709f\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"35c0c0ecff058594\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"ea6811edbf5bdf8a\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"fe293be0f2b3c467\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"a14e9001bdfb43d8\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"95da3d20a709f1b9\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"213d715f7098b12f\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"852546462454c3ca\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"e2111085df7d6012\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"d6f3dea02044d0c7\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"8f50caf6477ff575\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"6ceab6f83ecb8777\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"40c52ccc9e28420a\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"9482c5e7dd9732d6\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"4f25cd7e99c05ecd\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"553de28efdaffed4\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"eca1091e60da6208\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"784695dd1631c5a2\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"9e1e72824bc54faa\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"fe7a51b2fdc33e81\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"8d5e16eca668868a\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"0738b47b16aa0c8d\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"889c457202b5c5fa\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"9e34e99b7c2cfdf4\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"af2d62d7c90bf2ea\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"9b72e0e9bf7c657d\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"85785a4166fdf325\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"eef38942876ae114\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"49d62a8acc1d5688\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"b8d612d7f87b4d1b\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"5c2796ddc0ff7c89\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"f56adf6c79441c8a\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"7a147df7131641f0\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"75f605181eda1d89\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"3828e32d097f0951\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"456f216707a957cf\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"2733632aca0a5949\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"a68570c539510733\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"77a47d14c0e36a54\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"673b111185e358ad\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"84706d844b0754dd\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"749fb87603c090cb\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"e18b6266ea1c28b3\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"6b387be60ebb627f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"d833261eb6d695e0\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"0848b66cc9bb582f\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"96ec5740c0637586\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"88f8b4bda7aa46a5\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"f1c339d3dee83fd0\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"c716854c07281909\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"13291c31efba3875\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"a2ee49529d0e91f3\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"162c779131f45192\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"c4f30cb4f9ab35d4\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"cd13bf7a2d40638a\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"40a3597cd67ec869\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"281077b6cff358c8\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"1fe18414600e1efd\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"590147b6e5e1d727\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"921ddfaa02b745ac\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"5a474a42ad52af9e\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"ccbc02e605f31adc\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"536a4a4475967d61\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"0c3fe365d137a4af\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"a0f97436ba3a09b2\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"576822f33be0d15f\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"241b6594fac78628\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"5a68ff4f26e87c7d\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"0a255d5406421936\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"db118bd5e4425ef2\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"9f4e052049bf6642\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"c5b92cb53a69c85a\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"e36597832d64d3dd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"96d3e35b690c62bd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"76797b4674d0cfa0\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"0bae0ec37f09c60d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"f0f99a420aff3fab\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"e2a472dc383eab60\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"2fbf1dbd3adc6183\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"7564f21614a61fb3\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"ae6379a8f3b56725\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"582a219d42783c73\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"f0fbc22b9598718e\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"c100dc284b587365\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"1f27d7ce320fc85a\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"ce8237f5133910a5\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"9d65c18390960258\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"1d2e99a0c41e4803\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"85b16368f9f0fea1\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"db70f140d3c6f261\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"085e0e7385def194\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"d48ee7c6455384dc\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"e17ad7a3530229c7\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"b35ecf2b20fc1e5b\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"7a91bb4fc224ce10\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"20a6be1cb5a22b49\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"e622a651bd3d2f99\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"eee695944ac67848\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"335ffa9800279895\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"0e514f083b58ebc7\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"ef8f39fa1320862b\",\"/knowledge-medium/src/plugins/tables/index.js\":\"89c447810b78c166\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"3c8073f1af637ed7\",\"/knowledge-medium/src/plugins/tables/model.js\":\"f04ebec05afe065e\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"34e08c4abb8c3161\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"51c9d5230d47e6e1\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"aed57577849cbb0a\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"eea8166f7def5923\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"cfea954e9dac5b68\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"d30b8c7685fbad4a\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"2013d7505845048a\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"c6b0ae1e58819cbc\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"e60d30859e1b1902\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"e06d6d00ca0deaa4\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"7376bca15376360c\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"00164e2a64772a24\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"52fe4a990da90416\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"64f80b029d75f586\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"90c84405b00b0f4b\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"1d78e0e1a29d1143\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"a6b0ab43bcaabc74\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"f83ee9075875703b\",\"/knowledge-medium/src/plugins/todo/index.js\":\"db4be99472cadc2b\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"20b7bb9ba484005e\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"7356b36f2b6388af\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"06c82137a0dfd566\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"a5c724085036258a\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"ce806abe3b9b58ab\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"976a4ff99aefd8a7\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"ba36c72a134eaeb8\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"1b2199d180ded6f8\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"28ef3b2c75e44098\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"e736a2e6cecb2a31\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"f4500af1ad1f0984\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"498af256f0d0cb3b\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"4a88d21987bf3497\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"7749aa29f21ec1cd\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"aa7f1d181f216702\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"af3753d4532e5ede\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"549ad22f5bec82de\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"24c75c763abd6ab5\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"02f47e57e12ffea6\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"546e6ceff9f0d524\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"61032863e99bd945\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"9874fbe5b6834c3d\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"152409c8b01abf78\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"0965dad6b1007095\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"0d5c8d67b7335752\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"b89a3a1444db13c2\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"dc50e979abc48e1e\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"c8bcf2122c08c2b1\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"f0ec28b6c4242989\",\"/knowledge-medium/src/registerServiceWorker.js\":\"3b08942d5abb6ea7\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"5fc2026fa12f1048\",\"/knowledge-medium/src/services/accountSession.js\":\"106d5b2fd2f60c61\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"d19c8305018bbf65\",\"/knowledge-medium/src/services/authStorage.js\":\"ff7c260d20289bf8\",\"/knowledge-medium/src/services/powersync.js\":\"2c228de858945e19\",\"/knowledge-medium/src/services/supabase.js\":\"6afc4f7c34b1ce9c\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"fcb55b5701581d68\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"3cc1681a9a672a17\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"0b8b85100a1c2198\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"ef4d30f73354c839\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"b1bb766c7f7024bd\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"05de917f12e41d73\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"fae513d3b8087eb8\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"8baa2786f85c7673\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"8580650133b93a35\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"79bc498caff7bb6b\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"299855cd8281223d\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"4aab8b05a8775c44\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"8cd73b76c0c28918\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"f7246430077e8cb2\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"09b81fddb3e33cc7\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"c0602e3bf62b1548\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"cf31f2a90eac1faa\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"3336d7c3661e5742\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"100c078151385b1b\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"30a361905818468f\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"1f75326b486ef523\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"39b91dc1873c8b63\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"cc71b6f8affaab66\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"fe45db77a99be6c0\",\"/knowledge-medium/src/shortcuts/types.js\":\"d7323940d3c02759\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"889adb4ab912bc53\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"c569feb676c18c64\",\"/knowledge-medium/src/shortcuts/utils.js\":\"7a1610bf8ca3f7c4\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"fd83187497e0fa61\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"73ed5034b7d3adc9\",\"/knowledge-medium/src/sync/byteTransform.js\":\"3dd707874234bdfa\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"ddc889e18d9509a7\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"e72108544a3ae011\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"acf8501ad0f716f2\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"1ebedb0dcd2441e8\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"3e6fe4827e298659\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"072634627e7c0557\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"0e3e3222704d0bb5\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"98144ab3a5831b0d\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"e44378f6c7c20074\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"0f9453074baf8e3e\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"584ac1c82b188839\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"b868b80ab87ca4f8\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"721fd19c7b2e0cad\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"92eef9f978a8e2d6\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"5c4b730bb9334d78\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"ee5a0469ae348d2b\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"8d083280a876c690\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"f067bb7065b62018\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"38840175e2a72457\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"5313cee96b962146\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"ec8f5567571bdcdd\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"a6af6d49e2f6c979\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"65296ec14d596dca\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"ea75c17e4669a11c\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"4020b38dd0227a89\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"2001717a6922a3c6\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"e157b908993c94df\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"34e1e682417074a6\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"6b3788396e895575\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"cff2ddf833eadc60\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"9a2ec00dad231ecf\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"716a2f73d80b902c\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"4d5afb43566ec718\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"4496fe7ef18da72e\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"7391cfffbd58e16f\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"8c062f64eba10948\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"6c789949b5a34764\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"409bee54363cb4a1\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"2853a3ea82802308\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"7a32ee39feb62bbf\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"3ea057dbd00177a4\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"ca9653de0c25a6d9\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"2a3a018e049d938c\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"ea6c8f513ba90bf3\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"d9296ef166f68f09\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"bf3adfb6ab7f95a8\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"02846138372a7189\",\"/knowledge-medium/src/sync/transform.js\":\"f8048fc0d72a2cc3\",\"/knowledge-medium/src/themeBootDefaults.js\":\"5d29a8e0a761449c\",\"/knowledge-medium/src/types.js\":\"6856b5954a224e30\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"d7d1ec855e21975b\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"7b19aa43ee23b267\",\"/knowledge-medium/src/utils/array.js\":\"b84ad1b74fc03c98\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"b82de99716cfc591\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"7c90d32080cca11d\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"4c87f242ae539521\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"099e23e494154d22\",\"/knowledge-medium/src/utils/callbackSet.js\":\"7d6d77226b3c0d56\",\"/knowledge-medium/src/utils/clientId.js\":\"4ba6f99eb1e999c3\",\"/knowledge-medium/src/utils/codemirror.js\":\"e05b3176f88497e8\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"9672a089c0f53fda\",\"/knowledge-medium/src/utils/copy.js\":\"8c682fb5c4f56131\",\"/knowledge-medium/src/utils/crc32.js\":\"fa90d224a782ef2e\",\"/knowledge-medium/src/utils/dailyPage.js\":\"5e92e0f87010f241\",\"/knowledge-medium/src/utils/dbForensics.js\":\"275d82940a6a6a9a\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"4686fcff8302a82a\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"45cc5eb63085b89c\",\"/knowledge-medium/src/utils/dialogs.js\":\"4401d586b930c08c\",\"/knowledge-medium/src/utils/dom.js\":\"8c845ff9d997696a\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"c83875dae7d7bd34\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"40cdb0abce7f8ef7\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"57525d9a93e80f27\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"bcab749029bdd1fd\",\"/knowledge-medium/src/utils/flipSlide.js\":\"8c4e377a86c3d693\",\"/knowledge-medium/src/utils/fnv1a.js\":\"630385d57f783f84\",\"/knowledge-medium/src/utils/formatBytes.js\":\"078f72249f9e4c12\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"f464ee996acbdcd4\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"800cce3d49bb482e\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"68ef055b5c569110\",\"/knowledge-medium/src/utils/importFile.js\":\"ea32afdbfffce0d3\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"e708b16a4e67a2c8\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"d24fc4ae0a772b67\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"cce40253839e94e7\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"560fd7be06391513\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"07294aa5481d9c09\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"f7d4cd50fff051be\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"ac462d1845b4fa72\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"a5ebe73a8bad26dd\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"1d7b816a3cbf723e\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"fc4d1f5f5bb85be5\",\"/knowledge-medium/src/utils/markdownParser.js\":\"f4d7242add2af76c\",\"/knowledge-medium/src/utils/memoize.js\":\"2fffe2dcc9c48e16\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"909c63b748f3cf34\",\"/knowledge-medium/src/utils/nameList.js\":\"ee11504d0c0aba51\",\"/knowledge-medium/src/utils/navigation.js\":\"ddcad0e575b89e69\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"7878f8f632c0f464\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"470b460279f7adf4\",\"/knowledge-medium/src/utils/panelClearance.js\":\"317da90a2cb689a6\",\"/knowledge-medium/src/utils/panelHistory.js\":\"4d6d7cb0d71e6b54\",\"/knowledge-medium/src/utils/panelLanes.js\":\"0e83505c2c415c0e\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"d4680bbd10c7bae5\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"1f5e810516c1214e\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"4a4fe57c92ef2179\",\"/knowledge-medium/src/utils/platform.js\":\"41041c1ecfca79aa\",\"/knowledge-medium/src/utils/pluralize.js\":\"0136bc2e6effd07a\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"f208445340358add\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"d8b45be408ccc094\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"c57fb3e095cd779d\",\"/knowledge-medium/src/utils/react.js\":\"c94ea94caf57cde7\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"0a1750caece2b131\",\"/knowledge-medium/src/utils/relativeDate.js\":\"612ad4586b24e3f0\",\"/knowledge-medium/src/utils/relativeTime.js\":\"58404d2837a69133\",\"/knowledge-medium/src/utils/renderScope.js\":\"98f70be98e00f3e4\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"9d889098c0ad2154\",\"/knowledge-medium/src/utils/routing.js\":\"bdc583ab171df084\",\"/knowledge-medium/src/utils/safeMode.js\":\"0c4429713b7e6cf4\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"6569e62466c31bc9\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"ecc6d74562a1df1f\",\"/knowledge-medium/src/utils/selection.js\":\"00d0dfe299b8beb0\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"498601f8e6c0677b\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"9b81c4b14cb3106a\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"02522927b81d0ec3\",\"/knowledge-medium/src/utils/state.js\":\"2ef310745b7597c6\",\"/knowledge-medium/src/utils/string.js\":\"78924855207e54ba\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"9bc6ccfcca38f843\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"74aa2470d1dfc507\",\"/knowledge-medium/src/utils/toast.js\":\"4d97ebe27cc65054\",\"/knowledge-medium/src/utils/toggleStore.js\":\"6fd334d7739cd390\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"c072bbe7d7a668ab\",\"/knowledge-medium/src/utils/userActivity.js\":\"2c3c4ca63e1fcabe\",\"/knowledge-medium/src/utils/viewTransition.js\":\"2dd8a863b1c19683\",\"/knowledge-medium/src/utils/viewport.js\":\"b3baf1e542607dbf\",\"/knowledge-medium/src/utils/webLock.js\":\"52dcc81b39827873\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"43b0ed829fe18210\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"f55b457d24f2f419\",\"/knowledge-medium/src/utils/zipArchive.js\":\"3d5442d389669135\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"e9c8594c28284832\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"28b68f9e6b1c895d\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"b8a10df02ba2b6ae\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"8444ef7524dbb238\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"f79fd22afb618373\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"5bf85c15fdd61d4c\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"433634edcb6a52a0\",\"/knowledge-medium/src/vendor/react-dom.js\":\"eaa820625e5542d1\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"a33196dcfe81cf30\",\"/knowledge-medium/src/vendor/react.js\":\"fccdf954e42c846f\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

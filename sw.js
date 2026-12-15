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
		buildId: "30d8922b03de-08bbcaf9",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"41e8dc7f6fecf3f2\",\"/knowledge-medium/index.html\":\"41e8dc7f6fecf3f2\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-BBunBUmW.js\":\"bec8e463bbe34078\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"de008018414ac768\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BmTD4slX.js\":\"a9e608b6378afaf0\",\"/knowledge-medium/chunks/FacadeVFS-DtVyuTF7.js\":\"21baedf6e98d99c1\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BvEA8qJn.js\":\"9415dd8c6ce6b25a\",\"/knowledge-medium/chunks/MemoryVFS-BISIDJoB.js\":\"a279f26612315fc1\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Bl1eUVM5.js\":\"fcc22c935fa3ec27\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-wPUwBS9e.js\":\"4fc5eee7f6d0d4ea\",\"/knowledge-medium/chunks/Preview-CdR677VL.js\":\"0f6b7e2d409217a8\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BS41gfvp.js\":\"b13563c0c1bb23ab\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-4WotIjAB.js\":\"5240289b7d712365\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-XZZTVggi.js\":\"efc4c7df3174fec8\",\"/knowledge-medium/chunks/freezeExtensionImports-CUVNJhSE.js\":\"dbf5df2100e8ce9c\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-02hv2g7j.js\":\"7b534d8273c2a24a\",\"/knowledge-medium/chunks/react-AjOuGGrB.js\":\"c203b0c6a185ca28\",\"/knowledge-medium/chunks/react-B3r7jaPZ.js\":\"55e271a3e73b80b0\",\"/knowledge-medium/chunks/react-BUrOXVsq.js\":\"59c467c15bb0ad4f\",\"/knowledge-medium/chunks/react-BcBYNMyS.js\":\"11b2037ba93d5cfd\",\"/knowledge-medium/chunks/react-BcLPpw6R.js\":\"a625e444e47d6e87\",\"/knowledge-medium/chunks/react-Bkm9uY1I.js\":\"22b78cf63fe28ead\",\"/knowledge-medium/chunks/react-UidEjcgs.js\":\"0eeedcb857615cf9\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-Zl7B8nZU.js\":\"8f2c0369aabde5c6\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CVLHejQ7.js\":\"5af7546bc87c0bd0\",\"/knowledge-medium/chunks/react-dom-server.edge.production-B7uGAHs4.js\":\"3648621d258b49a8\",\"/knowledge-medium/chunks/server.browser-BuhBH5yJ.js\":\"6f857c93962f9e55\",\"/knowledge-medium/chunks/textarea-iZ6oqt1Z.js\":\"7ed557a6fe4f6754\",\"/knowledge-medium/chunks/ui-CXFfBeBa.js\":\"16b7ff9d43305e11\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"2d1f8b843463e66e\",\"/knowledge-medium/src/appUpdate.js\":\"3b85312b4e73d622\",\"/knowledge-medium/src/appVersion.js\":\"dfcb37b5c7586ed4\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"cb1d2f5189c98279\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"e3318334a0b50b5d\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"a50de99f4ff3c34a\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"460543e63c5ee8f8\",\"/knowledge-medium/src/components/BlockComponent.js\":\"39d82aca0dd1229e\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"a0ab880862fb0d75\",\"/knowledge-medium/src/components/BlockEditor.js\":\"b3d30f4c9d34cc34\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"3e73c589059a8929\",\"/knowledge-medium/src/components/BlockProperties.js\":\"c5b3bbf4a3136ea3\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"e109427e76c45502\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"9099d4c52a2b5b58\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"51eb4ef614e81d8a\",\"/knowledge-medium/src/components/DividerHandle.js\":\"ac5869ecb39fc048\",\"/knowledge-medium/src/components/DraftEditor.js\":\"0aa2f543bd23d782\",\"/knowledge-medium/src/components/GutterPill.js\":\"46621ed0bbce7635\",\"/knowledge-medium/src/components/Header.js\":\"437e87c8a8b66c0b\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"4ad867cc2fd52a70\",\"/knowledge-medium/src/components/Login.js\":\"7b6afe4b6e6a4ad9\",\"/knowledge-medium/src/components/SourceReview.js\":\"7b2d0ee5ed644f2c\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"d3e621b174b66299\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"1e3d9b8fd6d876d3\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"c855731ae19aba36\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"6532bcc8e3603a3d\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"e9060ce4aa34faf2\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"abf1d19d50ada18e\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"1a82694bb9941f24\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"abaca1291644bb45\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"637844659f3c00aa\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"409103827862de1c\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"911a6c886d2cbd83\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"6447e9f1ce524aff\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"ea0d03c5397a2b39\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"c0d6d346ee869ac7\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"e8a7e9ba9eed192c\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"16d957760a255023\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"a92f7f0a653f1b7d\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"0ae108a7e77ebddb\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"c2764b33fbbdca3d\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"aff189905968acef\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"fc9d2214c12485fe\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"705ccb5295386382\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"1a44394e42c768fc\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"b47e68123d116637\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"3f67822c92487f17\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"5cb35ed3ad45ad73\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"67368cca0e4183c3\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"a30176c10038884d\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"04a03f48d05b1bf3\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"e1052eea7ed761cc\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"d6991d17a59bd3e2\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"695deeb6994be953\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"b0e5e14de2332652\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"bb2ed9e3aee9a83f\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"2a3e88a9780dd4bd\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"c8963be026dff219\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"900508df60e6a0d4\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"db7183f67cbdf9c6\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"ebb984041a2758cb\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"375df476138c643f\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"446c634c59802d0d\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"df23b8503bd0bbbe\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"0686921a702e9cbc\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"c71b720e529278a4\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"2a972178d9d35586\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"e53966590f821cce\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"30f1298933a703d4\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"094acc81a0b7d17e\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"e013d4799ff99c21\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"e3c4ad0f9b826484\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ed81f75da3e4a575\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"84a03e115f92e1c8\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"abe3ef51b4af9220\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"5f2ea627e6af2f0c\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"575bf570afa38965\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"021b07405d8a1084\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"e77c1224c0d541d7\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"1319ae04c35c4073\",\"/knowledge-medium/src/components/ui/button.js\":\"f42b7253d22b8feb\",\"/knowledge-medium/src/components/ui/card.js\":\"17f44e1117c78006\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"6200d1cd0819e9fc\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"7f7a2402c590bba2\",\"/knowledge-medium/src/components/ui/command.js\":\"cb121c159d3d2e68\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"12e65a00a67dc8b5\",\"/knowledge-medium/src/components/ui/dialog.js\":\"58f5e493e9f8743d\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"3ea7662a783b15ab\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"e1a2a4ea7f3d106b\",\"/knowledge-medium/src/components/ui/index.js\":\"46d1f9db2745d366\",\"/knowledge-medium/src/components/ui/input.js\":\"d05ca6e597d7f6f2\",\"/knowledge-medium/src/components/ui/kbd.js\":\"5f1a9649256070c0\",\"/knowledge-medium/src/components/ui/label.js\":\"b84c54e6210f1992\",\"/knowledge-medium/src/components/ui/textarea.js\":\"66c4f713c519a239\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"17ffb338974a3eb1\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"cf42a99d4c046230\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"72d39feee4f070b9\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"a8045476f269fdc8\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"cab25f4a85bc4d58\",\"/knowledge-medium/src/components/util/error.js\":\"27fa5488bee4a556\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"f432729aaf077275\",\"/knowledge-medium/src/components/util/suspense.js\":\"c1df99f1574201b0\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"0eb23371463e802c\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"7985fcd68f1b32b2\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"59fec2bc2bb4e1e1\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"757eb0329e4784ed\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"5bf7f943056b43c2\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"7f593cca18d26542\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"1ad2ff3a648a3f0f\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"a6cde0ee671e5472\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"5e81d26042333808\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"5cb8cec62ece9862\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"ef94fa6935d54190\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"24ee11cc28fa4763\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"957f4d7b856e667d\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"93e3ebfbc3284b8f\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"f893cd89b7d7b77d\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"d2d38d5aff835951\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"b86b16affebf24e5\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"9e2ce2a9a7f2efe6\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"b291878f6340eb4e\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"c5d9190f03745b6f\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"0bab9106e36fd115\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"71475d6911c63768\",\"/knowledge-medium/src/context/block.js\":\"01045c61bb8a519b\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"913cb79706cd3c0f\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"bb02a369442f0535\",\"/knowledge-medium/src/context/repo.js\":\"b1fb9cd4392ecec2\",\"/knowledge-medium/src/data/aliasClaim.js\":\"f65b0d77af48a908\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"c93d77a09f2d6e8f\",\"/knowledge-medium/src/data/api/blockData.js\":\"469b2902ddb2d74a\",\"/knowledge-medium/src/data/api/blockType.js\":\"6dec9885bccc27bd\",\"/knowledge-medium/src/data/api/changeScope.js\":\"6c9fb754cc3646e1\",\"/knowledge-medium/src/data/api/codecs.js\":\"46e2205e0c707f97\",\"/knowledge-medium/src/data/api/derivedData.js\":\"b1190ceafdd1ed52\",\"/knowledge-medium/src/data/api/errors.js\":\"2223aeea7ed71e70\",\"/knowledge-medium/src/data/api/events.js\":\"c603c2e5b584d189\",\"/knowledge-medium/src/data/api/handle.js\":\"53d8c38657f77564\",\"/knowledge-medium/src/data/api/index.js\":\"483f044583def002\",\"/knowledge-medium/src/data/api/mutator.js\":\"d48e1341be5b71a3\",\"/knowledge-medium/src/data/api/processor.js\":\"ac63ced24feea765\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"5084d01616362588\",\"/knowledge-medium/src/data/api/query.js\":\"edea00158f194b4b\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"3c8881a1c0f5f860\",\"/knowledge-medium/src/data/api/schema.js\":\"53d8c38657f77564\",\"/knowledge-medium/src/data/api/tx.js\":\"53d8c38657f77564\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"c5f593e826d18697\",\"/knowledge-medium/src/data/api/user.js\":\"d2ebecd2e1dc904c\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"e1887d97785bd246\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"53e1001b93d6da46\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"614a69e59cdd98b1\",\"/knowledge-medium/src/data/block.js\":\"2297f84fff959060\",\"/knowledge-medium/src/data/blockCache.js\":\"7f9c817b0f4c53f3\",\"/knowledge-medium/src/data/blockId.js\":\"3e212660e41efcae\",\"/knowledge-medium/src/data/blockLiveness.js\":\"11335d0f5ae0f948\",\"/knowledge-medium/src/data/blockMerge.js\":\"55ddfc82ba9776ae\",\"/knowledge-medium/src/data/blockSchema.js\":\"ac2c6289b20d893b\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"b97881b461278d2e\",\"/knowledge-medium/src/data/blockTypes.js\":\"2ec289309a3cf547\",\"/knowledge-medium/src/data/childrenView.js\":\"aa5a349a6988fb99\",\"/knowledge-medium/src/data/clientContext.js\":\"c9a842f4b412ccbd\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"ac8b64b8987729b5\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"33bb537a6bdeeae3\",\"/knowledge-medium/src/data/derivedIds.js\":\"ef23696a599988a6\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"a08ab1f436ed7e0c\",\"/knowledge-medium/src/data/facetBridge.js\":\"446802f53065a376\",\"/knowledge-medium/src/data/facets.js\":\"4a3ea9f36e83e9b2\",\"/knowledge-medium/src/data/globalState.js\":\"cd5385673a6132e0\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"5db6b7f3fcdd9661\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"0bdffb47b96b04e2\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"27cdb0c9b4f98822\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"662e0ec0a1194b16\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"157b916da9ebe79c\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"b9a3b4b953893c8e\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"caa0a289b2c9d896\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"91bb082fea1bdab7\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"5259747f404d5529\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"c7db9d3f5ad5c74d\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"f8f599b749b3dff5\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"c143699a0e970035\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"a8ac1f7be3316b4e\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"f18db373e630fb61\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"e11ba6d3f1ddb46f\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"4da7ccdd99bae15f\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"9b1b431dcdb5b6ae\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"667e4e0ebce4ec82\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"9f5545370b0ddb72\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"8c6d9634d993c0eb\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"510515fa3257bb65\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"a31f1966907984bb\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"98ba5b1fff88bb62\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"8bd0b6f87906d623\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"a8eb1493d3703b3f\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"efcb4644d29a0e7f\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"64e30b7cc1278d05\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"3d17b80a5a9c194c\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"1246e4b71e646636\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"e64fc8d050006335\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"8610e96e758d9a2a\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"d5ec04e07db2fd1a\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"5e2e2facdc9dd35a\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"f1ff4778a4d4c42e\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"67a844df739691d8\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"22aab875c1df4ef8\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"bb6df2ae0f45b027\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"0a21fe81c567cb1d\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"4d789c6701d5dbcf\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"999eee28760be8ee\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"3036f3f26522c12c\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"1cbb51f881d59876\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"3722a10391eecfd9\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"e9f23b633c28951c\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"a56e5c1dbdf5e959\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"c4f6b082fc103a51\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"6f434ffd9c505f7e\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"5825b22d3b1937fa\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"32d387f392b88788\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"5179ec0ed2a8028e\",\"/knowledge-medium/src/data/invalidation.js\":\"48b656f0f901a27d\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"d86818907691dde0\",\"/knowledge-medium/src/data/kernelPage.js\":\"7d6e30c101fcd2c4\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"e7e6f6ed67786aed\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"937c2f41a62e52e5\",\"/knowledge-medium/src/data/localDbStorage.js\":\"750c1f44f678ebda\",\"/knowledge-medium/src/data/localDbVfs.js\":\"5f6205e654d59853\",\"/knowledge-medium/src/data/localSchema.js\":\"743d75508c509e67\",\"/knowledge-medium/src/data/maintenance.js\":\"505ddfb358fad89c\",\"/knowledge-medium/src/data/mergeProperties.js\":\"f3012662152367e7\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"70e1ae4533490154\",\"/knowledge-medium/src/data/migrationsPage.js\":\"acd64a70620cf47e\",\"/knowledge-medium/src/data/mutators.js\":\"3808bf9b5daae162\",\"/knowledge-medium/src/data/orderKey.js\":\"f03db4c0faa77dc2\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"46183cce4de0335d\",\"/knowledge-medium/src/data/outlineSurface.js\":\"6c9bba9808fe192f\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"024a96521c8211d4\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"de95d7efbfcc3d98\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"b92e8b5788a77ff6\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"6536848eb760b633\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"e498027f07284c8a\",\"/knowledge-medium/src/data/properties.js\":\"7a1794a4087568cc\",\"/knowledge-medium/src/data/propertiesPage.js\":\"27c1d0b54ae2bee8\",\"/knowledge-medium/src/data/propertyChildren.js\":\"b9619d1b6d397e8d\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"600125b9e8424487\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"b23cad027569c630\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"91b385fde7456fb2\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"7a2c62eab28d90e9\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"bf2bb0b79d4ef3bb\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"0150d357c8afba23\",\"/knowledge-medium/src/data/propertySeeds.js\":\"34943b43d53a0cdc\",\"/knowledge-medium/src/data/recentsPage.js\":\"482fda6aae88c493\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"68287b5a130c1ad1\",\"/knowledge-medium/src/data/referenceBlock.js\":\"21cff16195623b5f\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"78d8f54f91d6517b\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"1f3cf0cf0b01c2d6\",\"/knowledge-medium/src/data/repo.js\":\"19c80e4be0c5b235\",\"/knowledge-medium/src/data/repoProvider.js\":\"03af8ef8e8f7b42c\",\"/knowledge-medium/src/data/rowProperty.js\":\"a85128e4474f20a8\",\"/knowledge-medium/src/data/searchFilter.js\":\"4acedf7f21728da8\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"9ab1b75bdd06c3bd\",\"/knowledge-medium/src/data/stateBlocks.js\":\"245f6afac2834d24\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"090157bfca517f0e\",\"/knowledge-medium/src/data/structuralInsert.js\":\"d086ddc951c950b9\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"254aeecc362f4214\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"2698fed8f4d2b6b1\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"56cefdc97a8db658\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"d178f47d34b8269d\",\"/knowledge-medium/src/data/targets.js\":\"c67d771bdb3a584f\",\"/knowledge-medium/src/data/typeColors.js\":\"efd185d1fc894bf6\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"ea4fe7df245b248f\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"42341addca9ae120\",\"/knowledge-medium/src/data/typeExtraction.js\":\"e20c8fcebb34e9b3\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"f6781590290df50f\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"4bb2291027326a7d\",\"/knowledge-medium/src/data/typeSeeds.js\":\"00aea85b5eb336d9\",\"/knowledge-medium/src/data/typeTagger.js\":\"238366b9b7b0b01a\",\"/knowledge-medium/src/data/typedRecords.js\":\"43ba53d38cea621d\",\"/knowledge-medium/src/data/typesPage.js\":\"19e85b11c029934e\",\"/knowledge-medium/src/data/userPrefs.js\":\"970e03344f6c8d98\",\"/knowledge-medium/src/data/userSchemasService.js\":\"1f52d0ab8937c49d\",\"/knowledge-medium/src/data/userTypesService.js\":\"81c5dd0b37878a19\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"6e418ea3d3720eac\",\"/knowledge-medium/src/data/visibleChildren.js\":\"6854c10e5e53eb14\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"7117b908ecf7e050\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"5f9ecaf9c95bb3ff\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"b2289ecfe5ffc398\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"be24f3e129411dc0\",\"/knowledge-medium/src/data/workspaces.js\":\"282d5abb238b7848\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"f1de27398a707d10\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"129d82417c546644\",\"/knowledge-medium/src/editor/atTrigger.js\":\"eb33e5eedccdb90f\",\"/knowledge-medium/src/editor/autocomplete.js\":\"891afb7917aaeef2\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"566b6a9c8fde1ada\",\"/knowledge-medium/src/editor/contentFlush.js\":\"6b2fbbfc926ad0ed\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"9522717118020567\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"13693fe9ab1c2726\",\"/knowledge-medium/src/editor/insertImage.js\":\"ce378144f7050385\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"0e7c3725d3bb53ab\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"f16974b2f47595a6\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"897a9ae169095a55\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"f68df736c545fc9b\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"4de0fcd30e0a3972\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"1aae14734bcee3a8\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"7aa2012f5a9f7b6b\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"6beb2dc0c11c3053\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"310186ca7566c024\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"f679c78a83ad632d\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"fe3157b112fd9a6c\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"dc2c0cd72a6a7f1c\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"a153b2896432c5ea\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"4cc00ff82cfe2981\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"3d984e447d3fad85\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"3c828aa4f3270a7d\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"9689af999eb549a0\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"54d38accb928432a\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"c7cfb2dcbb2a3505\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"416dbe90fe7f9608\",\"/knowledge-medium/src/extensions/core.js\":\"32eee7e3754edf45\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"63c042f47d37fd8a\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"1b0807a280e08b47\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"9494491d03c7da5e\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"3372b354f2e2f231\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"1e14767bc90c4e90\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"7c87e32741d89e5f\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"bfaff9ed7ab45b58\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"b9810e465e79e207\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"65c2500b6856009d\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"82fcda532ce0cb04\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"fb5a5bb431e1b47a\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"cd440e9ab1d7f20c\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"c5c8c4546b12d4c7\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"dfe4a5275336556b\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"8464c92af007b9a7\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"2fa012322136ff4a\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"b800f1ec79b34a3f\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"96626e15ad727cc8\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"ea8d144d2b02787d\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"dedad2ed8dea10db\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"f4ec67370ff730c5\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"efaa7c7b2f2cf8b6\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"28e13dde4f84369f\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"db42f5dee76e5c5d\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"a3a0622351933a1d\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"9238fd626cd6d69d\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"156eba0cadade452\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"cd0d5ad64ff4a0f5\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"b23899f664fdb9f3\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"375cffd67eb3ad0a\",\"/knowledge-medium/src/facets/facet.js\":\"f930a0c7883595b1\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"391713730a42854c\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"3328f4f79822b773\",\"/knowledge-medium/src/facets/togglable.js\":\"9a265b50729d053e\",\"/knowledge-medium/src/facets/variantFacet.js\":\"0feb9787e2adfa74\",\"/knowledge-medium/src/facets/verbFacet.js\":\"38e5851636466f4b\",\"/knowledge-medium/src/hooks/block.js\":\"1764f428ef742d6a\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"1a014b1912ba5377\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"55437a4baa245da6\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"2ebe60587ffb1f83\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"9e5b77ce87687ed4\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"f5b3e8c894d3152a\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"03a940dd26a5d66b\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"22eee814a1318dc8\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"49aadf712de2bcbc\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"14f2ac88a826105b\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"84610bf4c7ec7fc9\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"e84ab8b56884de42\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"484e32a577971076\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"e2a9b472efb10803\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"4039aa5378137592\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"37b58c452bb06f5b\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"848d5d0d9bab3cdd\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"08a5a1fc0cce07fd\",\"/knowledge-medium/src/lib/utils.js\":\"799cad9f1d5f9bd4\",\"/knowledge-medium/src/main.js\":\"c88dd69653d39b7d\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"bbbb8c4a8c9c5265\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"6eb007e496cfdab1\",\"/knowledge-medium/src/markdown/context.js\":\"544f69dd6f9a088b\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"cfc853a2daea4498\",\"/knowledge-medium/src/markdown/extensions.js\":\"37ef74bd6f8641e5\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"793986ede62b366d\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"0fcf028a4e8187a7\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"9406c0cadb468e03\",\"/knowledge-medium/src/minimal-editor.js\":\"d363cd0b7e9b2986\",\"/knowledge-medium/src/paste/armedCut.js\":\"9388d6fd9e2947e0\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"2757fef6c0b13a39\",\"/knowledge-medium/src/paste/clipboard.js\":\"236ac9a95aa29354\",\"/knowledge-medium/src/paste/decision.js\":\"3119654f8d6a7d90\",\"/knowledge-medium/src/paste/operations.js\":\"d176472805599328\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"80f400b22fec9671\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"af7e5cd55524c592\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"8c66798fd8c2ab71\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"3da5da40aa0a8a14\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"53dcc0d272871e5b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"2efcb7fc2d49656b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"b15d91c881efc5ec\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9d74978e7d167755\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"606dcb21adf4eddd\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"739195c467ecb35b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"d7a46100160315c1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"5632d222d1e864fe\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"9bf4f1b9cff9da8d\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"3f70265c75b46243\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"5906d8b8f3989c7e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"243bd4001b81dc8f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"7f73b9b67412a2e0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"ed8eae641168f63f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"c462345f28fe4e6b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"cad84c4bbf264726\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"8ac83d4edf6aa626\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"016972185561c3a5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"f1dfd5f8b7ba24e0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"ed1b7724229449a6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"94485469569e336b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"6c352b80bdd7bf68\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"8b416cf44a9c6f03\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"097054d90983cd3d\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"150cdd659e0ce725\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"bd7d7b6f4e3115b9\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"254ea2179df5ca14\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"6b4934879095ae4b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"d7285e793c25ee8f\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"61bec4a1c7a13dc6\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"8ac43a57cd47439f\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"27ad759458c7624d\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"d2b82a10cd4555a5\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"bedbaa9ffc278f43\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"54c907a6eb6d14bf\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"09e5da0c83a396eb\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"c7edea9c70d63486\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"b85e91b7c5225896\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"cf3916531eee4af0\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"42fd40ab733b79a8\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"684602965183759c\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ece802892c8568cd\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"396478a84d2da266\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"70aebfaa3d3ceec1\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"9efda56d095bcebf\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"d377dd87f1734f83\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"60d16b0e750fff47\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"401b114996683154\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"8a12c4f00abfdf2a\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"e1df422c35fc6485\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"2bd61664a0de9d48\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"ddd47396a6bf271f\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"c5bcce5b53cf2c78\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"20449d91a1d6575d\",\"/knowledge-medium/src/plugins/alias/index.js\":\"095b406b41265825\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"14bb08df2c961075\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"3d01fd7c14abc7ff\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"81b028986a7e3057\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"f9108b312b53ebc7\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"9fc10f5e2e38256b\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"37e5c9bada414edc\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"2d6ba29c8e9fdbff\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"fd7d0a4ba1702c5e\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"1e962db41170fed8\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"67fcd1509cb62fbb\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"89d7e990a84d1fce\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"475fcda5950a2e9e\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"369f198f2ae63b2d\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"e65718a5ed457a74\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"d55c3bc77b4ff6f1\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"b8926633ea9eb07c\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"1469d7650963c070\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"789511c2aa87615d\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"5ef31e13e0492650\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"07e3c398a5414881\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"e10b61530661484a\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"871128ba7ec8623c\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"ed922fbf21839641\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"a9d574fa24877848\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"4f6c7157e13f6625\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"f27bb7be66da89f1\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"ec39e757a4608f98\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"caa6aac3afe38d2c\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"1db3053f415866cd\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"957130d8ad5d3f64\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"7ce6725731af9361\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"69ae1c21d2e42757\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"5f1b57430724e749\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"967c39694aa0673f\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"ac7e25cd1b3e3eda\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"790c60acc85c2ac9\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"6601d84ed8d105f7\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"dc0385c37ed8246f\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"a0a79cd88c59afb2\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"95471b946abd8003\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"9ff00434ba06c2fc\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"f3643c5fc06759e8\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"09cf244e456be296\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"02b6ec1c49957622\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"bd7189e321a8e9d8\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"ff3c04be7158b964\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"7da59677b8f7e9cf\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"af0697c98f038298\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"c90b99d05aa4bd33\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"d8d573c4453e4796\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"ce9578f040b91213\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"c9568ec126096d5d\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"21db64a6decd0960\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"ca45f794f789bfbb\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"1e07b17fa551b63f\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"028e8152c571ab0f\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"1e7c6f1a3de3b1a6\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"714c91d6c23e86b8\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"fd001e61142089bf\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"5d9918b79cb69e3d\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"539bc90e093f695f\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"fbb3aeec9db1c8e4\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"96b51fe8ec66c453\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"e08b21d4c95df5cc\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"6019df4fa46349ec\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"b68016fee99631a6\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"6d861d3968156335\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"d6e13fe9f72f9391\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"570ea4f5230488ed\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"a5349e1fd625659c\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"40dc191248846f91\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"80e386aacd440c4c\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"a724ade08753933e\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"0b7ce3f8f95f7c93\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"bb1ae35485a73fac\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"44b2777096ca203e\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"f8fcef9d8beaf4ff\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"8ba4388fb87e169f\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"d7a3c0d20a8aa3d4\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"0a29c993318e083e\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"a78a1769f454f0f7\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"c33eef9d5a9bcada\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"fb8ed48aa60e3db7\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"a29377041491ea13\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"fa8ed67fdcaeb7d1\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"37ae8dbd08f09026\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"4d1b85bf5e456b21\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"3a2dea00dc1c03f2\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"0ee9c1f251d3cb2f\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"26603eb9d18a012b\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"92215241270ed279\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"cc1f4c5293e1464c\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"3da73df4547de925\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"3a1df7b7ac77140b\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"74d0a0441f168b1c\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"a45645bfcb0711d8\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"f3ddebf12ad3db8d\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"497c638791432f1e\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"903ee21ef7405786\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"ce87554a8fcf6c8a\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"8f3a4bea571b96c1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"a8e48199f36e15b4\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"7ca25d2611162e2e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"8b19de3470921514\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"9317425e92e6c25f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"6401fbbaf5b72c97\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"a14be1de738919db\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"908d42ad430d1995\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"097b6139a1890dfb\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"5c4b3e44781f9859\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"872cb0017bab4650\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"ed55159624b8d454\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"4c984d05d945cacf\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"4fd7d73a1d109e39\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"1e023bec4f67ce07\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"999e2866715b4bb5\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"ee4e7e9ac18e351c\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"9b425e9d9d110754\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"eedcae1d9b8a8a8b\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"1ca437b4e2dc0694\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"56b7800e99b5fec1\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"0a9c231e5693fe5b\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"ddb702eaef27e9f5\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"8a71c8cbacee5f56\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"0eba0b7efdfcf297\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"1a0a17154323a275\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"cef4d86cf681f6d4\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"f7650aaca0f804d6\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"53e2f9b9a6833e11\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"f9d6d82b8eac3f25\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"80940b73fa0920df\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"0f5debf11e3e9808\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"c454696f5834538c\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"df68cfaaf03f40f5\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"355cf75e3ec0a7a3\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"9f8661b14fc5d7d4\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"06508cf8ca64fe62\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"ce1c87f2b00066a0\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"749d2921fee63681\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"2cfbb491a38e4272\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"3039277aa4210010\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"64e7af908c7133bc\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"9ddaa8dfabfeed5d\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"e89d64a1f43aabd0\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"bbbc9fa019f8d0f7\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"bbffb8c13950595e\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"aeeb4e82ccf21ca2\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"e5ec8b78116eb5cd\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"7f8d1bbd8c82804b\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"ea89ce9398670f42\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"3482315e5968786f\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"1b613a2af3133140\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"572040a97d8cb4d8\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"b270323fc3a497ab\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"1c73957c370c3e35\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"0af5d9f89a780380\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"07a0330dbf621bd9\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"8324d9e794a8b4cf\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"cc2a9e38d788e4f9\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"adf907341d42da80\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"bc041e9f4d9ad5f1\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"67e4c6eea1a38b9b\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"7d2fcc21470fcf5e\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"e3b91b60722c9104\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"fbf34d76fcbee8b8\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"29ebe362c3d64651\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"2df681d7246ee0f6\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"dc9e9f46596457a0\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"9fb9c44c50493cb4\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"317862c880d158ef\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"3779b5947c2168ca\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"d44bcdf791f00dd5\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"02c21d5f614aac2d\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"49e19ff8229fb590\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"d5ee451f2f6e66d2\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"ef504c8bb9871ec6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"5d79475860ad280d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"3954dfc042381e65\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"4ae665c369a532a9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"8543afd243bb8911\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"5fc308c282a67593\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"1164af56c7316ea8\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"0f7c35bcb5e76e23\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"e3275de1453d6c37\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"2bca5d9854dde4a9\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"061e3880f722d1b3\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c2c7a48ce1865fb8\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"09f4fabf9c847ca4\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"2acb56ce982823f3\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"8c2a8129f92cc84b\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"4be1c1c52993ac2e\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"1b036d0fc68e97f4\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"8ba435d4192478c8\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"8774bf3cda89caa3\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"f22490f39bd54909\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"c3f49bc124931978\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"b623911016665812\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"6d56a1dcbf0c5f2a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ce9209a0464bf3e2\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"c37ccadaf300ecef\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"86564a9aee57dc54\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"3670b465d73a0e76\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"4b5eb6e6b0b50cc8\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"41cf5602f2ab3a6b\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"3f05ce10a16370bd\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"ce05c7dc44efbc64\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"91ec2a2896c17a8e\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"0911d581408be759\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"18beb25ddfcb7ffc\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"250013ed270f98ee\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"1d2bd495b36d8978\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"5c66f2606d407090\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"8c6dd422d725fba1\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"a6096033ac7fb497\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"6c9dc90e644cd8fa\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"1222148a5961fda8\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"fa657b639f0c11f5\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"6afe2227ad6040c0\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"05f08d1c17ad15d9\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"997c8bfc90c9035c\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e6b95c85a2eca47e\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"4181bf9af3b352b2\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"b95053f87ac0aa37\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"c89431a434ce07c5\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"45423a817aea8711\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"a1bf7988a5f0859b\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"e6e60ac1ee7b1b9d\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"f0fb4a7a52441cbf\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"ff87419d0cab7e7c\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"1902265d1bd6fffc\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"a932a5f7ba83be28\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"b60ec16a66f31fd3\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"e9bb2d9b65a4d1c4\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"ce8142bd52b91e8d\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"158d21849f69dddc\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"d83374b89ce17113\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"1b561c0fa9b2f466\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"43b3c39a906989d4\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"c451438c87aea954\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"3cc0462cf341e795\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"c2ac5b3ee1e99b3c\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"e1c0716b1c0c4c46\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"d215e87863ae195a\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"44427b51e3104acc\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"85628539014d5d9f\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"cd6b774c0bdd35eb\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"c9c49c8eea930bab\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"c99629d71589c63d\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"05be7a7781db459d\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"ff046954ef7d9b7f\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"44476294d8790a4e\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"16adf73a6d419504\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"1be7a6b3cb07a16c\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"33f63334894538ea\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"a23983a35ef16a8e\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"3b42556aa1e0284c\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"b1b3d9dea9279182\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"a092aaeb31527c6d\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"922ffcdead38f0f4\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"4a6c1f3eaa2fc4e3\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"74d43381a31787f4\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"10d7125b90705aee\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"613367af59130f98\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"7a74147c057d3a2d\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"5b790624f2ed1572\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"a244319f718c02d6\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"68275a0ab8f0ab2b\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"67c4851d87731eae\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"c7fe0d846b2e9367\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"74d989b8ecea1b57\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"0dd49dc408c2a297\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"76414219200d01a6\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"d8c67ed9a594a182\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"345122d2a05907f7\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"890c28bea2a63cab\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"55e178f6799fbf32\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"83c499dbe9544343\",\"/knowledge-medium/src/plugins/geo/index.js\":\"c2e455f2fc0a8ed9\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"112ba35b59ad8483\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"65cc37c9596a337e\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"970855a3b8920d53\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"c11e82af08388cd2\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"ee59ee41efa63594\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"73c2dfa961308f26\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"2385d411a6151434\",\"/knowledge-medium/src/plugins/geo/query.js\":\"df0abcc3eee084c6\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"62ffa3abf94904a8\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"9bd1bce669421753\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"88ab837f7ad72474\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"b737dcc7f226352e\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"979cafcc11e13172\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"87c71a1a1c4b0cc4\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"745c866dad571ac3\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"2840bf9cfcc599ce\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"ec69beefea9411a0\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"313decca8bd51c9d\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"135193f63b13e0ff\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"2b424ebda014d9aa\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"ee6a8152afbc1b67\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"7fb7dc85632edb34\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"63c42b1e978f5121\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"c428eda28f827f15\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"4ad1b46a76530346\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"b972f8861ac62a72\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"1a074cab54ceab29\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"a67abe7cd9e74729\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"af1a1a26c4d08131\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"fe1f3e35916df3a0\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"d4394301099743d6\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"fd34b58cd7482c45\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"f7d6883fc101cd28\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"bd18fc0e6c3fb156\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"8e2f937a23ae9ea1\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"3833b4bc6f8606e8\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"275f244b670b9b61\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"946cfd86ca874b0e\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"31cb02870af31617\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"5610dbfa3826c02f\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"01b8fadc4b8e69b2\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4f725adb26d9c8b4\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"3b98dee7f58709ab\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"e97dcada1d458483\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"cabee14e9a600a58\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"587ccb899a3fe31b\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"b75a1258cffa7071\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"e5cf71471b93629e\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"779ec6766e97da06\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"0b8d0f6b27b56ad4\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"abf30fa8b4695bed\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"f17c452376ea2492\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"4409f9052dac47dc\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"1c407c4eaf52ec80\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"a732c097bafc0fd4\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"89dde85ca29e2f80\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"9455205d1bfaab22\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"7345f90f85be6fc1\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"fb9ddfb425cb8bb2\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"24bc458e6e0b8427\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"935999909a87ac5b\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"26b7ef54b470c4b1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"597ba2c4b43a2d17\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"58fae6fd29416fd5\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"834bca118caa3be2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"8c93cf79ee191b6d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"40ca344ee4b98198\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"c4a5e36705a0d165\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"86c0df00e29b54bd\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d9d36cb35079c06a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"5d05d3d71cbfcc80\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"0041c33037773d08\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"6a8fd0fbf049e103\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"918b30a518538bc6\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"410cc4769e4feb31\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"f243d53a3a49cadd\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"4e2e791d6d77b08a\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"28484ebf6bd52acd\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"f946728e56e1a9d5\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"557044f96e3fb468\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"6e13fbc6db0e2b07\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"2f83512e982d37f8\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"d3a4c4934f90fe37\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"af1a17aae4011d0f\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"3f8ece89966d51fc\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"5dbce32c7e4893ca\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"731c7a7d9a53d210\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"e06cb48a6a7ddb93\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"809a242861e510d0\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"24fc58ed8f67d562\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"e55d3b834555b400\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"1094990eac5a984b\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"71abbff4144c69ea\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"75a3125764bc3645\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"a4b593d468cdf5f3\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"f47cf7605b8683b6\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"4de5e30edd5e4fa4\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"1aa80069dff72051\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"a477e12dab375187\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"31e394fd55620400\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"1c77e3acfa959654\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"9cbcb1cbb0728418\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"c37dcff1d1e3ea09\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"17dbe4c0b6f77d51\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"5d81f6cdac1ea923\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"85415c36e5d7bf78\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"da7074545d2cfbb4\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"9a288bdfa4858694\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"b67dacbe931f3727\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"48e0823f73d0a946\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"6b944532dd800efd\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"773ee928279ea12b\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"8693f709c4bdbbe2\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"d30834547b7f4bf0\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"8f6abd6fb0d95220\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"424493dd5b5b547c\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"243ec53b820e94d7\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"cc9a90d71dd800c2\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"3f0bef4d076b4bbd\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"bfb97933fb4d3532\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"9690ec2a414fd2c8\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"32e9edae4acf93b4\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"479b7a67e8147c26\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"44c940823914aa68\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"ae32779499cba9b7\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"197c618a3f376400\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"17b2da9bdce870d1\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"d7031800ad8f79fb\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"80312bca36d9a203\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"473a02ac6d0cc361\",\"/knowledge-medium/src/plugins/recents/index.js\":\"123862c1a9824874\",\"/knowledge-medium/src/plugins/recents/target.js\":\"49ccf7ac54dc6fd4\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"97c29b3e216b2bd5\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"fef9f391554dbf5f\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"d527e489aa1a3e06\",\"/knowledge-medium/src/plugins/references/index.js\":\"b4f340d0bb281871\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"e2839f4f96956c93\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"50bcc8c433350756\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"d4b8b2f58146b96c\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"aff214d1f5b0567b\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"5fe5848dc12e376e\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"b0568ebda13d0701\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"178272a96bfa1dae\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"90c2f43f6b049020\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"685269c1f8d9f356\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"c49b622846ef8fb2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"ecc92a614d9244ad\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"05f6f872dddc29a9\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"a1b56e087c401b96\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"ffc1006d77e4cb01\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"f9693e8ca92244b0\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"b5089a161a763e84\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"23bed30afde6058d\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"46b8d73f1a31420b\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"143a1b1dd71e784b\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"6e2b90ea990b2398\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"aebaca2796b27eae\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"e5f02f77c3a08395\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"c842bec4d2e47553\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"8945fbb250c49815\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"a0851b152a91c93f\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"f86f58b962df1ab8\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"7f6e925129b216e6\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"c6976826f7d53b65\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"1dc529379a086c5b\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"ac98e6a54308cf27\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"5ef4da1d57a1ec2d\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"87bdff022d1aa881\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"d61a5d3dd82e5292\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"0734c8413f34d84d\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"0b8cf7ddd6287389\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"8439bec0da029ea8\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"941a3628024c5fb7\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"761fc924d08ffb74\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"c8bd02943e6098d8\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"4906a13c37a644ae\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"3062c475843f2930\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"bb7c684817b3d6d1\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"dde0d0725042994e\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"db55f2b2cb69a349\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"70f89b1f0c2d7d0d\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"8410bfbff0ae6b58\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"d6bda4e1e38029ec\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"64ce3d2ced489292\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"29486c9ef9fd1121\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"0d2edd81d9c8ccd0\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"682394503da2e42d\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"4fee202c44cd0f0f\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"706fc0f56257ebcf\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"5d1a06414b290b66\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"91aa71863219f641\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"8f01e68664846a79\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"686a3f24a14ce61c\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"fc0aab365966373b\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"16ea1fcb0bc91bd8\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"eb91488e96e03a0d\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"5fe8c1af83bb001a\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"04e0ecf9cf298cda\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"11a61a555ea52b20\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"ea2970f6803ebe0b\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"095b4ecd38711e34\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"e19b6f3974f373f2\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"6e4b7ea302c1c044\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"50e174d4f29810cf\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"5d1dc083ff83de14\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"e6e9981378c97f58\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"3a3c974a0f906468\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"c67ab59dd350c97a\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"ea978d98077b8662\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"f58dc18f73d6227d\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"5759a6d8aa346e4e\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"4c2e36059230ee27\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"782764b8e6a58dda\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"e296f113726f6f5f\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"65e906c4f77fefc5\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"c956857aac175223\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"1f7af3b2a4288200\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"d0f730c3b8434a0a\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"a8925b051feca6c8\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"6171440a8a8af79b\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"c7482a92640c5ea4\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"1525d2c7eae467c4\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"cb5a927348026982\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"142b9ca639bd59ca\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"aa5ad0a55619d36b\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"e2d3982090f2402c\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"30faee3e1d8cc55b\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"60fc17a3cbd2d7fe\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"924cec6fe3f53d54\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"e7297f8a9d68561a\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"c5b941ff01b0f713\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"b10e70150889b4a5\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"25af723f89360fe7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"9f6417f24868deb4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"0bc9d6f9110349d4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"0bc1f6aef6bc8899\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"2b74f0c65341581b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"f6ba8dce4d617198\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"3f876055d7906587\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"5b2a057d0f63c6e9\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"6d2352659ef1717a\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"ebd07967a087fdaa\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"c9d82aad3c49752f\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"24d76d29fa3d0cdd\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"c90dbb88612f3f0b\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"81299647325a0b89\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"441b7727ce86c530\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"4351d57511572f4f\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"6af10c2419031d31\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"776d1987eebacd58\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"7318bb26ef81dd5b\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"328c3f043c7c6a56\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"994391c1cc8d51a6\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"f380137e26b8d2cb\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"5192eed298c1bba9\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"5d0cfddf1ad94ba2\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"4f08039675e69d85\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"30132ee195807790\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"befc5281b538a380\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"4aec10b79b35ed43\",\"/knowledge-medium/src/plugins/tables/index.js\":\"e0be340eaf9fd7c6\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"c2e0f9983a2db873\",\"/knowledge-medium/src/plugins/tables/model.js\":\"b5d579b1b27853c4\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"77d2d2ded9cf9c48\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"4e477662337c492d\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"d0b8d9b3797cada6\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"9f612c326dcb0d9d\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"7b10e92322f6ad59\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"2a949038a07044dc\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"cd73ae8ad99f29d6\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"124651782a47ce74\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"026dbf96d123d85e\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"16fae74d744a2ea2\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"24f057c434603c46\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"233e9248489a2528\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"7532b91160117df8\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"f6759b77f38c3a1f\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"588677ee8115bf1e\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"3fd5ce049384e803\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"439462b9fe44979b\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"6a62f9fdd798547c\",\"/knowledge-medium/src/plugins/todo/index.js\":\"b666ed3faad8de25\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"37f95613997e019a\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"149f899b996f1ceb\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"84cf0165f3dadc0b\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"7f5cd0e362570ec6\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"f4f2f1fa3f68acad\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"d34883f34b6b1d0a\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"9f3f66ed517308d6\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"01d8c59d8498e4e9\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"266a203fd07e1de9\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"50cc5de9dc042c96\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"86ed934e7b77db45\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"6004a12560cc3705\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"d8f2ea88bd013ab5\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"9822865020e2f1ad\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"782802acad8d45a3\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"b531383de953e36f\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"ce6dde703c7f1dba\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"38fb47df044e3081\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"a94863de3912642c\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"cc0630b8f6b6d08c\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"aad98214396b07f7\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"1a923b4929f6e792\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"6498e6fa15104190\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"c49b14e544154421\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"a12025f7849729e9\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"90dc1269f6d2b8af\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"506546adbf49c597\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"941f9d952a9b991d\",\"/knowledge-medium/src/registerServiceWorker.js\":\"ee556afe4cfebc65\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"fc48e322b521bd53\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"2bfc8639463e7f56\",\"/knowledge-medium/src/services/authStorage.js\":\"0d9e745814ef06b7\",\"/knowledge-medium/src/services/powersync.js\":\"7cae2a076827cd56\",\"/knowledge-medium/src/services/supabase.js\":\"744e3d7d36aed685\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"477aa61e25c6e5d7\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"88050b56f69ca0e1\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"2b808bb25cca6f8d\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"3f9fbe03179bfa5c\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"84bdcd8edd9f3ad8\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"43c5aa787c08a2dc\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"94bb3cb98669299e\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"d6256709a6c8a3f5\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"828095f8931f7213\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"91c27f0f7b29d017\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"7b63f16de4f4a363\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"b7d64e20eefce4b4\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"ac6b0bad1e6e839d\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"6509b3b610d59dea\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"723fba9c8db40840\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"999d22752d21e4f0\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"1ca61653b262238c\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"f9b7b70b4fe7e1d8\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"46f32b77db16574e\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"6028ea8f6dc1b3cb\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"53ffc39ff6f56fea\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"7d487e04b16b6509\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"6e1295b3861ecbab\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"11054cb62900a1d1\",\"/knowledge-medium/src/shortcuts/types.js\":\"fc79ea9b6f89db9b\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"ad76715490d889e3\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"da00d6e5e7fc31c2\",\"/knowledge-medium/src/shortcuts/utils.js\":\"df8bbb8dfe533501\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"671249bfc292c60f\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"97e973d6048cb9e6\",\"/knowledge-medium/src/sync/byteTransform.js\":\"a486720e3f41494a\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"d4518c5f007eedd5\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"3606fe603185f14c\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"f792e46a23d0797b\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"bddb72f6a44d57f9\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"93b578e53c1668bf\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"fb56cbfe5e7bcb5e\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"62bb78f89b16a3c0\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"15092958c81bbfbd\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"7966c1e8c2bec53d\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"171497067a150523\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"812d17aefc904765\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"b14fb1d2322c022b\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"a6a92a59527a5d24\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"dd3e05562afe30b8\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"d452dfdd2866a4e6\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"e50361128e53279f\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"73ea66615635eb3e\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"fabf6a68aff80753\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"fcdfdd49165ecea7\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"c7b0c4ec6f09a581\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"b15d8bbc0417505a\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"5f62ebf7ef52016b\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"aac2acee666b77cb\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"c5cd827a155817bf\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"38f557e96d592e4e\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"a47065b1a89ce5b6\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"3891dc58a6e42823\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"9082db8cfa67b7a5\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"a2b5aaff63cbcb5f\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"bfd8b403f4df6ce5\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"6e832964953812c9\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"739052d116b065f0\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"523cfa9da6c2c996\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"474c5d1d9e003f5d\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"1a2b2e061b958144\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"bb7a708a05e78af4\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"fafbf6792ec7d9ce\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"a2453d1a170118ac\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"27bbc84e864f7e34\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"1e97197277dd86c5\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"87d6eba2e3447bd3\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"e03ba03e14c1ea4a\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"a99159f8410d6d7d\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"bfbd8c09a6aac70d\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"ee6b25b57efa0141\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"0facaac0cd6f986f\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"7eac4f4f481a357d\",\"/knowledge-medium/src/sync/transform.js\":\"c86af6221f2d50c9\",\"/knowledge-medium/src/themeBootDefaults.js\":\"a38478fa691d4c13\",\"/knowledge-medium/src/types.js\":\"8ef52479ae6b3065\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"becc1ea5c3a87f8f\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"84c99ae14d448064\",\"/knowledge-medium/src/utils/array.js\":\"7a743b7102432c44\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"df761847d8888121\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"c572ba8ff84df6b9\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"bcacccea7533c80e\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"81a4302cec8137d9\",\"/knowledge-medium/src/utils/callbackSet.js\":\"b72b9ef504b4edf7\",\"/knowledge-medium/src/utils/clientId.js\":\"775b92c2ac3a6bb7\",\"/knowledge-medium/src/utils/codemirror.js\":\"4c5b68797650ce1e\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"ebe636c46610295d\",\"/knowledge-medium/src/utils/copy.js\":\"794ca5577f203e8d\",\"/knowledge-medium/src/utils/dailyPage.js\":\"59344f9e9259468b\",\"/knowledge-medium/src/utils/dbForensics.js\":\"b507390f3c467cd5\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"ccff6b59473771a0\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"b84d5f9579f3a44e\",\"/knowledge-medium/src/utils/dialogs.js\":\"4ff0f5ff4fbd87c5\",\"/knowledge-medium/src/utils/dom.js\":\"2b335228da36d22a\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"79abeeabd345b7ae\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"4ce938d063319720\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"24e7d74d07036f13\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"50f0d37854973068\",\"/knowledge-medium/src/utils/flipSlide.js\":\"f2cbf49889e12c67\",\"/knowledge-medium/src/utils/fnv1a.js\":\"c761f8d56aff65ea\",\"/knowledge-medium/src/utils/formatBytes.js\":\"1e949e3cea4a9680\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"348718b0489ac378\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"49f15e957a792e6c\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"c6d6d979519f9a3c\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"4c8dd99a86afed12\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"694f613b8b2b0734\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"7a7956575d743f7f\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"4359b10743ba8241\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"a90872c95d0f7fc3\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"a1791b1cc3d9d547\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"5dfe692666737751\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"c437713552eb673f\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"6679b932724848bd\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"5120cf1230391351\",\"/knowledge-medium/src/utils/markdownParser.js\":\"6b121e0629176abe\",\"/knowledge-medium/src/utils/memoize.js\":\"c669e13933b81d22\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"1adee0353b90e814\",\"/knowledge-medium/src/utils/nameList.js\":\"cf1815869da1a2fb\",\"/knowledge-medium/src/utils/navigation.js\":\"a3b5ee9d31b14c3a\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"4db04f542fee8d2e\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"9fd0ff9565a1e5fa\",\"/knowledge-medium/src/utils/panelClearance.js\":\"4e6df941e348b738\",\"/knowledge-medium/src/utils/panelHistory.js\":\"d461cc2f5964c162\",\"/knowledge-medium/src/utils/panelLanes.js\":\"4db6941eae712cf5\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"d22e2e67e6bf3c10\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"e559c453733cdbc0\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"adc70e77510ad2bd\",\"/knowledge-medium/src/utils/platform.js\":\"c17cd16dbf905da2\",\"/knowledge-medium/src/utils/pluralize.js\":\"d5e6f45e6c7859a6\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"49e59abcdcc55565\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"acc07694fc85a729\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"c1e9eaee39524203\",\"/knowledge-medium/src/utils/react.js\":\"da8fd78bcd532318\",\"/knowledge-medium/src/utils/relativeDate.js\":\"cd8de83631d7528d\",\"/knowledge-medium/src/utils/relativeTime.js\":\"a7096cb9432d3dcc\",\"/knowledge-medium/src/utils/renderScope.js\":\"c1ed713785d371e0\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"d597192fe64f6305\",\"/knowledge-medium/src/utils/routing.js\":\"7d5dc4fdb8066245\",\"/knowledge-medium/src/utils/safeMode.js\":\"8a4059b1a29feb07\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"164e68a0eb1fdc5e\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"39745de3d1105e8f\",\"/knowledge-medium/src/utils/selection.js\":\"2ef89020488df735\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"6f4f2f1b2c214df9\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"d3246adf6a4c630f\",\"/knowledge-medium/src/utils/state.js\":\"c897e7d9309e55c6\",\"/knowledge-medium/src/utils/string.js\":\"2da41d0a4c895e57\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"ce4f67a522532c16\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"48a010f72a3239f9\",\"/knowledge-medium/src/utils/toast.js\":\"234515563129cd89\",\"/knowledge-medium/src/utils/toggleStore.js\":\"86684a1be7ffb111\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"72f7dc919fd1a2ab\",\"/knowledge-medium/src/utils/userActivity.js\":\"2b5a596808731923\",\"/knowledge-medium/src/utils/viewTransition.js\":\"2f7060e8ff0dbaf4\",\"/knowledge-medium/src/utils/viewport.js\":\"157bbb030201b693\",\"/knowledge-medium/src/utils/webLock.js\":\"3b0d71c2114f5327\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"91a2cefe0895531f\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"ef983423a0b41073\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"77a1c8be0953d763\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"8317d397de9e39e4\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"3ab198d98da965e3\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"5b10b363838515f4\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"94f4c14e45da18e6\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"bb0419f101370dc2\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"f640ca599155d4f2\",\"/knowledge-medium/src/vendor/react-dom.js\":\"d619dfe8930575e5\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"0eff167b10b050cc\",\"/knowledge-medium/src/vendor/react.js\":\"ca6dad5f272678b1\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "6569b1fb81ee-a5ab3482",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"bc292c3f12c9303c\",\"/knowledge-medium/index.html\":\"bc292c3f12c9303c\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"7599f0088f3bc2bc\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CMVeOuGt.js\":\"7558c28c6c55e5aa\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"6aa95481ed8d8f40\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CjIZf0bG.js\":\"f89260e8d3dedad9\",\"/knowledge-medium/chunks/FacadeVFS-DStqsgKi.js\":\"73cc12d19396a3e0\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS--sdWBJai.js\":\"83dcb4740709f250\",\"/knowledge-medium/chunks/MemoryVFS-PPL3PbwW.js\":\"ab7215969f39f5d8\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-D1DEbL6c.js\":\"f1e8801793df6b77\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CetLpiP1.js\":\"95201f622875753e\",\"/knowledge-medium/chunks/Preview-Dxtn4ot-.js\":\"270d3655fccebaea\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-D5ZZdBiB.js\":\"f435f6e452c54d31\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-DQfIH0li.js\":\"4b206703e90695c4\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BJliIFOY.js\":\"4cc613f432a2dd0b\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-CXBNmB5O.js\":\"3f2b22af6048f123\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-8pEvIFSo.js\":\"831a7d68a7587abe\",\"/knowledge-medium/chunks/react-B636gblo.js\":\"fd76c45c112657ea\",\"/knowledge-medium/chunks/react-Bi87nZL-.js\":\"b44129a3efe05e34\",\"/knowledge-medium/chunks/react-C0fuiKoW.js\":\"41b0625d2152f898\",\"/knowledge-medium/chunks/react-C4OiEvso.js\":\"15d9bd28138e0ab2\",\"/knowledge-medium/chunks/react-Ck48Yxtc.js\":\"c96ceefe649e75a3\",\"/knowledge-medium/chunks/react-DA7TP6-c.js\":\"06e89b5bb28b0846\",\"/knowledge-medium/chunks/react-RFwftqlg.js\":\"1f94be4bf8db569a\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BPaDBIl0.js\":\"afa46a4639dbf7f6\",\"/knowledge-medium/chunks/react-dom-server.browser.production-D9KG9yTU.js\":\"1745667701bd637c\",\"/knowledge-medium/chunks/react-dom-server.edge.production-D2asj9fM.js\":\"b929258fa8ebddca\",\"/knowledge-medium/chunks/server.browser-C72kfdoD.js\":\"2d3163247bdc6b64\",\"/knowledge-medium/chunks/textarea-DYC2AB0X.js\":\"92fae7dca8980b44\",\"/knowledge-medium/chunks/ui-DZh9wcQw.js\":\"acfef392bf597d50\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"d73bdac63b9ba65b\",\"/knowledge-medium/src/appUpdate.js\":\"ab7c555991258219\",\"/knowledge-medium/src/appVersion.js\":\"e4ce50bf2e4b57b8\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"694cf79df05233b2\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"20b550e9c335d2e1\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"9d03599c1aa71a7c\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"41d2ac4ad0437462\",\"/knowledge-medium/src/components/BlockComponent.js\":\"42d9e5dee84a60d7\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"92a0d10774344dec\",\"/knowledge-medium/src/components/BlockEditor.js\":\"e2a23368dddd679d\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"4176f7aedce9c670\",\"/knowledge-medium/src/components/BlockProperties.js\":\"58e8c94f56de7f6f\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"394cc2e7aed6538e\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"0901761a600d7558\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"6774973ebe92adb9\",\"/knowledge-medium/src/components/DividerHandle.js\":\"2b323d0d5a498c24\",\"/knowledge-medium/src/components/DraftEditor.js\":\"ec18edb260bff65a\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"1684ff6524cefce0\",\"/knowledge-medium/src/components/GutterPill.js\":\"12e7c97b51e9453c\",\"/knowledge-medium/src/components/Header.js\":\"16394a90536229b4\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"5a80dabdd5ead981\",\"/knowledge-medium/src/components/Login.js\":\"f33f5fdb0e3171c7\",\"/knowledge-medium/src/components/SourceReview.js\":\"29fc020a582aabe4\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"e8eb56ebd2ba561d\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"bc033055a6540cf7\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"2e2ab8a0b0dac122\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"cf3199ceb4e55140\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"85507e21e78b1643\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"37ce7710eb91b740\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"b1e455148442960d\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"523a108fb9a91b4a\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"228d7e9ac8653cdb\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"60a207d59f2686d5\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"a0d9be9a62f73bb9\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"7da41ce6e4d5f705\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"57bc51016632b587\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"4715d2a680d09582\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"4ec323ab24422b81\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"93defd949c06a661\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"eb30e1d079110a7e\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"9486fc4a67ee6584\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"a353bcdb8545d796\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"623d72bfa792563e\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"ba36c82af8478893\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"a58319ebc21954b2\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"d3e4cbf979ef8e6a\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"f61a7cebe6b1ce19\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"e6eb95f88852f3fe\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"15893d23b759a411\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"cf24195f772dd1c8\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"33c37ef6ec921022\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"d8465c2a121e8967\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"0fd9dbfa243edb66\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"fe4c3c3a298f3249\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"251cddfce84864b0\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"68b4313fafa9ac4f\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"d6b01704b11feac0\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"6dc75245fb7f568f\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"8c979da46d159da5\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"2dfaf9e0a1341e6f\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"b084871000f69fc4\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"bb8873f6ee7b774f\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"c4759210a8a48229\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"ac66d2e6bbf69dc7\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"95100f4ea7e5df4c\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"e399da446393b454\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"23773277962a1ca3\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"9ed97d50727d941e\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"4ffdfd5b59f34dc4\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"7f52f1c7689ec02d\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"173c0a63574d730e\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"7c9b2304c5557135\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"231d6d90911cffec\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"aded2ef8b00fadf5\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"a7b6c48a1f095240\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"3da35acf77b48f6d\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"8dd74a161ae8583a\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"c24f4b11524ed5aa\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"1bd187e5284c53f8\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"fbdaf210898fee07\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"32d2951c95725506\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"fca059b11dc2a539\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"0adb0af997627f02\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"9bd4d46706d0ed81\",\"/knowledge-medium/src/components/ui/button.js\":\"f73b829eed9a92a8\",\"/knowledge-medium/src/components/ui/card.js\":\"3e1d10a1c889ad2a\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"79682b145547f481\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"e50cb7789eaeb2bd\",\"/knowledge-medium/src/components/ui/command.js\":\"1e5b79ed4aac596c\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"1c2ff167f2dc0c96\",\"/knowledge-medium/src/components/ui/dialog.js\":\"dc9f808e7b893da9\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"51d6792e05c6f605\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"c7c306acc3f93fc6\",\"/knowledge-medium/src/components/ui/index.js\":\"75b1679265c4f181\",\"/knowledge-medium/src/components/ui/input.js\":\"f4b3ed9e00dc82c7\",\"/knowledge-medium/src/components/ui/kbd.js\":\"31528371125f0531\",\"/knowledge-medium/src/components/ui/label.js\":\"2d691d6497eea390\",\"/knowledge-medium/src/components/ui/textarea.js\":\"5f056f5e1f695a8c\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"eb459b54050d25f6\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"98777fdfcf6cf670\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"71e8b3b4d14592f1\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"b3443293f753b903\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"7d64a37dbe9775ae\",\"/knowledge-medium/src/components/util/error.js\":\"99cf7bde91cee994\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"6d69f65d911d4b33\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"1132e4ce31587155\",\"/knowledge-medium/src/components/util/suspense.js\":\"82ec64719388888d\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"e3a79bb5958a66d5\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"e63de565fed7063f\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"ef48cd1ac7edb9b7\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"19564946b9a6f919\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"1ccd49b11b33933c\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"acb56f86cf4e01c6\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"122d1297f695bb1f\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"8bc615ce5c24e08f\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"d251d63d45c5ba5f\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"fd06fb96ebbfdc91\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"787fb2b10c511aa0\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"b2a46a924479f017\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"310a3e6010e01500\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"d60bc2a9811cb723\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"8b215d3cd560b401\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"1d0464c34684148d\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"ce3cb5e59c55ce1e\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"0e7580345e1328ef\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"85fc93fcf8e33a1f\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"874e65971f231c6f\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"ea9d54be6983da07\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"449165cff71231a0\",\"/knowledge-medium/src/context/block.js\":\"b5244b859a25ad7e\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"fd844d4027bb9c17\",\"/knowledge-medium/src/context/panelControls.js\":\"d2736275bd4cd260\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"73a09c9e3f64caef\",\"/knowledge-medium/src/context/repo.js\":\"f7a5bad965812df4\",\"/knowledge-medium/src/data/aliasClaim.js\":\"0c1f91ac15179bc7\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"7487e0e7bb9e096c\",\"/knowledge-medium/src/data/api/blockData.js\":\"e42582ebe3b156ac\",\"/knowledge-medium/src/data/api/blockType.js\":\"639bfd37d132f53b\",\"/knowledge-medium/src/data/api/changeScope.js\":\"5c67bcabca4cc28c\",\"/knowledge-medium/src/data/api/codecs.js\":\"b6d76db2c383b900\",\"/knowledge-medium/src/data/api/derivedData.js\":\"d17f9802028d134a\",\"/knowledge-medium/src/data/api/errors.js\":\"2b2746c7362ac14d\",\"/knowledge-medium/src/data/api/events.js\":\"eac679ef32089603\",\"/knowledge-medium/src/data/api/handle.js\":\"fe8ddb1832cf9589\",\"/knowledge-medium/src/data/api/index.js\":\"0133734afde8ff7b\",\"/knowledge-medium/src/data/api/mutator.js\":\"605cffe25728b14f\",\"/knowledge-medium/src/data/api/processor.js\":\"3fc59b5a45eecccd\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"3511fdb24e0b321d\",\"/knowledge-medium/src/data/api/query.js\":\"5b608870614f6c04\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"3cbb6af9ca99e391\",\"/knowledge-medium/src/data/api/schema.js\":\"fe8ddb1832cf9589\",\"/knowledge-medium/src/data/api/tx.js\":\"fe8ddb1832cf9589\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"00fcc1dda730b003\",\"/knowledge-medium/src/data/api/user.js\":\"99d789c7cfccec07\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"7a73e0ba73561a2b\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"11e7ba4be241099a\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"55265adb38d1561d\",\"/knowledge-medium/src/data/block.js\":\"0313d2f3d47a5f69\",\"/knowledge-medium/src/data/blockCache.js\":\"7f22f082e338317f\",\"/knowledge-medium/src/data/blockId.js\":\"4ee1f6fae0667477\",\"/knowledge-medium/src/data/blockLiveness.js\":\"a4ef49e31a253a2f\",\"/knowledge-medium/src/data/blockMerge.js\":\"9a7f1a43980bc2c3\",\"/knowledge-medium/src/data/blockSchema.js\":\"330312ef813ce4e1\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"bad3f4051619fb41\",\"/knowledge-medium/src/data/blockTypes.js\":\"b30bedf35a1eb7f8\",\"/knowledge-medium/src/data/childrenView.js\":\"0fb515bfbd370832\",\"/knowledge-medium/src/data/clientContext.js\":\"7daaa86400883e2c\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"c5445ac3dbf0fc39\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"72e727b06e486102\",\"/knowledge-medium/src/data/derivedIds.js\":\"94c1331ff9f37450\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"36288bb0ce8d1d9b\",\"/knowledge-medium/src/data/facetBridge.js\":\"6b4b571ce3eff334\",\"/knowledge-medium/src/data/facets.js\":\"51aed76df9d050db\",\"/knowledge-medium/src/data/globalState.js\":\"f17037d782e85910\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"c19812559e303441\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"19fe5f89d970ed56\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"1f2d29294ff3c046\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"266066ec355fbf4b\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"439beec2bc548558\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"e3bf64de013dec46\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"1d3c6c29285c6d48\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"f2b3f5b4311b85eb\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"f5ec7afc9414b4a5\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"d38b36250eafca27\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"71c6f386b1afed8e\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"6b94e99539155536\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"7e6014f01ac16451\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"beafd0dcfd9db623\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"eca09cc33fc7ba0e\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"9b35338ae72073fe\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"b83e109f60532a04\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"d12aaea800caa9ff\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"a2b0651512fa6388\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"302782fd8c064471\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"352839ea28acb580\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"cfbe98fe550ae917\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"8fcbc8b418b47469\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"ac858fa2e39e23a9\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"98cf6c7f1a106ba6\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"cb7a8f7f1240288a\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"ae22585a27a05754\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"5a85e83ed2185026\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"6f3c4605acab8340\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"27e664919cad7781\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"21d4ae622044eb5e\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"dcf1807e162a67ce\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"2de84bda5fbdf8e7\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"c97cfa44c816330c\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"715801757b13ad49\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"003e68bdcf439e0c\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"a64de5a1fc94546c\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"9ed24d7a3b5ad1f0\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"c970f42e772b1afe\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"ce7dfee79f1a4075\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"6f4602afde2caac6\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"a3a682f1f573dd49\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"a133abd35872927e\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"ca3d0eb6a47e6725\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"2b7f12010e267b8f\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"1a35594d0aeca4ba\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"1c052433377b083e\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"db72fbf3313c9b97\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"08beb52842e5c46d\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"0af76d142ddd0bef\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"a755d821bcc1b459\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"3b6cf7376901c5a8\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"a871b58a119381a4\",\"/knowledge-medium/src/data/invalidation.js\":\"1c15ebf18f3c7f87\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"5331019f6516b13b\",\"/knowledge-medium/src/data/kernelPage.js\":\"661591eaa54095cb\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"3b7b9f27c71e2b4a\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"866975597df1cf10\",\"/knowledge-medium/src/data/localDbStorage.js\":\"f8b54e1d069c5b3b\",\"/knowledge-medium/src/data/localDbVfs.js\":\"02eee3ec32f62d8c\",\"/knowledge-medium/src/data/localSchema.js\":\"e8160028a6dd2e90\",\"/knowledge-medium/src/data/maintenance.js\":\"302848ea7e1dd6c8\",\"/knowledge-medium/src/data/mergeProperties.js\":\"b8a1a24299dfcd88\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"ec00483ff2fb919c\",\"/knowledge-medium/src/data/migrationsPage.js\":\"56e9b45353a0ad67\",\"/knowledge-medium/src/data/mutators.js\":\"47101becdf75a9be\",\"/knowledge-medium/src/data/openEditorState.js\":\"4964ebb1d7e4a26c\",\"/knowledge-medium/src/data/orderKey.js\":\"def07b5800dd3182\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"e71db6c02274dc01\",\"/knowledge-medium/src/data/outlineSurface.js\":\"2c26ca87bfdd43c2\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"3c224962a3291744\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"d527546df41ca46c\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"8f9240dc24e8af8e\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"6f002a5009b1a22d\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"3e9bad14d7f5a65a\",\"/knowledge-medium/src/data/properties.js\":\"3053503e5b9c1e0f\",\"/knowledge-medium/src/data/propertiesPage.js\":\"3d804b90a290ff30\",\"/knowledge-medium/src/data/propertyChildren.js\":\"8e6b10851758e122\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"3555d7bd9465fa97\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"1fe0f7a85f115f2f\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"1f0b8402dcac49ab\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"f24e98735c0a011f\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"fa8ba1db994be6b1\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"73d957b82f014141\",\"/knowledge-medium/src/data/propertySeeds.js\":\"860a9b0fc95546f6\",\"/knowledge-medium/src/data/recentsPage.js\":\"2273e3678d5503eb\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"2e570057e8e30efb\",\"/knowledge-medium/src/data/referenceBlock.js\":\"a30103043182bbfa\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"14e03d7f4cec2cd6\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"a01e1f1fe12e5da0\",\"/knowledge-medium/src/data/repo.js\":\"e4f226ce86a104b7\",\"/knowledge-medium/src/data/repoProvider.js\":\"39eea82038c2bd8c\",\"/knowledge-medium/src/data/rowProperty.js\":\"ef55e0ad47fb008e\",\"/knowledge-medium/src/data/searchFilter.js\":\"710c6ae45dac3815\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"690e7ae9427d5abf\",\"/knowledge-medium/src/data/stateBlocks.js\":\"b40f851d00e427a7\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"045f6d6fa8520b52\",\"/knowledge-medium/src/data/structuralInsert.js\":\"4d4f3b5d38bc6c91\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"995c8756b3f19593\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"db6379a98f463333\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"a79b4ecbb0abc403\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"b425077b930a0d0e\",\"/knowledge-medium/src/data/targets.js\":\"b0e6ea747f1c2b94\",\"/knowledge-medium/src/data/typeColors.js\":\"1c5aa1ecc3662ed9\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"fba0f51c568821d9\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"3d75a11cf7c10c5d\",\"/knowledge-medium/src/data/typeExtraction.js\":\"e385b5ef4e4e1774\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"545b0a66fd4b74ba\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"c2b3deaaf204cbe6\",\"/knowledge-medium/src/data/typeSeeds.js\":\"d4b44102d342ec7e\",\"/knowledge-medium/src/data/typeTagger.js\":\"0e5ca045700c7073\",\"/knowledge-medium/src/data/typedRecords.js\":\"0182de5b0a468f1f\",\"/knowledge-medium/src/data/typesPage.js\":\"e25451458bab90db\",\"/knowledge-medium/src/data/userPrefs.js\":\"91370f3f62c14a1f\",\"/knowledge-medium/src/data/userSchemasService.js\":\"8a45ca7839a3ae42\",\"/knowledge-medium/src/data/userTypesService.js\":\"2cdc342f9d175dc6\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"4a167ff4941814d9\",\"/knowledge-medium/src/data/visibleChildren.js\":\"ef8e968fff11baba\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"8d7960efaefd0243\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"96c6789b5130c76b\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"4069c12855fe426f\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"b4e1a72ddd401cb7\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"41157ee48cffd5d9\",\"/knowledge-medium/src/data/workspaces.js\":\"555d2ca4f51db37e\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"eb8bf06bfccc87a3\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"cb5c38cf3362a129\",\"/knowledge-medium/src/editor/atTrigger.js\":\"a2d95b58abb2e0be\",\"/knowledge-medium/src/editor/autocomplete.js\":\"3d926667be5f916d\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"d8c41f205c83bfa3\",\"/knowledge-medium/src/editor/contentFlush.js\":\"aeae4efd3bf7b3ee\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"19531c08f03e431d\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"241391396b8dcf59\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"d3ab424685b79d63\",\"/knowledge-medium/src/editor/insertImage.js\":\"3db3095f75edad40\",\"/knowledge-medium/src/editor/openReference.js\":\"a722a8cb3d6ad772\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"79c8c50ef4ea2dcd\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"320f053794a17d60\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"d3245cfb37912ff6\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"8f2f3c4335202547\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"6ef442bf60d36e5a\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"0ed27c7310417607\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"8c024df9d8d7994a\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"b962107a938f8825\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"e3d09d8eef5b5e72\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"19240e4983fd1b82\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"0844ef4a690fe3ba\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"d8370803d2f6632f\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"56d671869fae13f3\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"d8c4384d4c142546\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"b4e4c430fd5905e9\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"090c8641d66f6e70\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"6e9a3e7098b30303\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"ad9223a01c734378\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"c2570137a75d8ee8\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"ad6fca4e371e941a\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"8d8a3245f35eeafe\",\"/knowledge-medium/src/extensions/core.js\":\"3f4b0a98f8b671f9\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"d6c203eb19715736\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"1ff22b1a326cc8cd\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"c92869a0bb730227\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"86fae771bbb7fb8e\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"12c1a46ee63f956e\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"fba88d6d1d4ad4b3\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"0ba8736f8edbc94a\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"06fbcc96b5978892\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"ec2d96898bf431af\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"e2c068975fadb0ef\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"bd4964d955e5bbd2\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"25b6e2dfce1bc8ef\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"468a43fec330cad5\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"81e3c158b9270614\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"fc483c93f909ba1e\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"0ec81aba09196d1c\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"164bdf56ea2ac03d\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"42445012ea7f2016\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"975f82479bda7d94\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"49a11ae082ebc96c\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"cda9bbf433d68038\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"75a2ff47cf40b712\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"00fec9811d8c1271\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"80962c4eb42be1f9\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"fc30be0eba8c7768\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"1e9ab22e1fa6cb80\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"99426a932fba240d\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"102ff5d52088c6e8\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"af91d2b13d5c8b29\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"ac523477db943799\",\"/knowledge-medium/src/facets/facet.js\":\"fd53330a4479254e\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"c8cab5ce729f7969\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"2aed43e01d35f053\",\"/knowledge-medium/src/facets/togglable.js\":\"72ce041f8b4d7bb4\",\"/knowledge-medium/src/facets/variantFacet.js\":\"fd83291516f0b67c\",\"/knowledge-medium/src/facets/verbFacet.js\":\"3575599bcb069972\",\"/knowledge-medium/src/hooks/block.js\":\"d67dda043238cb12\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"771030fe31f77295\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"9e6b963406c8fe2a\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"0f8cbff10128caaf\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"4a97d08ac41a0950\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"434e0d7fcb2b7a39\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"c747be31076641d0\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"f281a64dbbee3975\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"fc9801a4a2cd406a\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"54a67764dbd357c7\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"c06cca710e9d28d3\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"4e728670df3258d5\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"13054286f20b2798\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"515a90360c5c4572\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"b32f1add27b5b7bb\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"182e5210b7cff044\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"86a121a0c359b777\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"653aab2fdaf31d6f\",\"/knowledge-medium/src/lib/utils.js\":\"f838d8415caa6919\",\"/knowledge-medium/src/main.js\":\"f37bc53887552479\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"d8dc2f54cbfe1f52\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"722df343cfd8c097\",\"/knowledge-medium/src/markdown/context.js\":\"b274a585e84991c6\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"3e1d37df8eee9c87\",\"/knowledge-medium/src/markdown/extensions.js\":\"c54bebe7b83b2c35\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"f67b74ee36d8152f\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"d67e8f3155d70e0b\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"8f43fce1c8944e26\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"e0d6861208afc5e3\",\"/knowledge-medium/src/minimal-editor.js\":\"690f5242016ca451\",\"/knowledge-medium/src/paste/armedCut.js\":\"f9582563bc3300ab\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"62c890d1f49db257\",\"/knowledge-medium/src/paste/clipboard.js\":\"58a5ec238d3430bc\",\"/knowledge-medium/src/paste/decision.js\":\"7282f6f8697386d4\",\"/knowledge-medium/src/paste/operations.js\":\"2bf8b6a47b2c381f\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"c0766055ec4ffa9c\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"17f564b61a2c995f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"446d449402a1f1d1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"729e0d2b693fe5e8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"57d27a7872da9947\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"7e2098a5577d0b08\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"652205bf6a09c0bc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"f44d3272cc5b1d3e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"50b22d63580af249\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"02231393fe4cc80e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"4d4624ee6a3c6c18\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"4f99e17aaf8c20c9\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"6547c8298e529fd9\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"2e53ecf2f29274b9\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"863bdac1c68ff0d9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"86b43bf22cefcf95\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"a5202c1b4c8d6476\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"1e549129d7131dd8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"503ccfd5151338a2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"db30b7ec6a2e7c9e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"e89ccadcc047519b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"7038d6045c3455a5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"fe88179a7297d498\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"961acb33f73304e5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"24206ceafa305e9b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"042dc0679d221c1d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"493986a5ad3e3e29\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"3c37b0a2e7420524\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"c62d2e7371456ba7\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"2e0fd86102c6387f\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"bc8dd39fd53a8739\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"141a8ac7c5237be0\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"322a85da79cea331\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"7d3477b63791b7e3\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"acdc5aa245f1e53f\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"d0e3c520be046ca7\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"2610c2e535c37070\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"3e087f516998b6f7\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"6f58666b16acf024\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"1ee72b9319786121\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"b0bd66ba0765a245\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"a1b037707075aa17\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"1b7c616c1a8fdf95\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"f12654efbfbdda22\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"e3ee945cb19050ce\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"8d9b7535090a8a3b\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"13695222a43ec46a\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"9fd9abc60e8516a2\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"8cb7dce1470a18a4\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"23637e5bbd4a0faa\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"f2155c87798f8f62\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"f448ef192f4d4fae\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"b73c12cb6f207ef2\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"5df4e78ee2441fc5\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"7bf73b4749c0a56e\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"4cd865419bcccc22\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"2ed1d3c97ed0f7ae\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"46184449202e6611\",\"/knowledge-medium/src/plugins/alias/index.js\":\"b6567764ea6fa5a0\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"c9a7c7cf4e10e7e3\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"8596d21bc93287f9\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"63fbe03d5aee1b78\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"5f54b98936f1c1d7\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"9e2a42395654b85f\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"801c08c5aa645766\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"78c13657d147cf46\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"913a667ee38bb82b\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"c98e68913b3e041c\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"62ea29da2d3e7710\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"53f29fdc482c8e41\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"8ef280ee1e7fbcef\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"f49fb7e41042754b\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"85075f7f1ffa3ab2\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"abdaf144b1c2297b\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"e490343e6e10bb2b\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"6482a83c2d4b0877\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"06082dbdefa1edb4\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"fa806bdb552b956a\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"7067d57fdb968f3d\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"3c3bbb68c33944e3\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"f299722a02893b8c\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"74af8fd849993081\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"d25c200cf0f2881b\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"a98bd3d60523f7b1\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"09f0b1db0861ea1e\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"88d2e6e6450057cb\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"b44848d7fced55b5\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"49737bcbb2fa66cc\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"84aea2101b165ba8\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"e7ad4ff67b3cbe32\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"a8698d65a97a56f9\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"0af0c9158d4e4a4c\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"8a77b930732f60a9\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"e3f8af506d9c7a09\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"48941752a28a9912\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"75400ca795582442\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"371f6366dfdfb080\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"95932e8b68ce849d\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"954cc83518f90c5d\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"d753c36eb7dec78b\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"015183d5d84d5d87\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"f48e65cfad21c93c\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"966b078a4fa9ad6a\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"b1f5b973a15a5f17\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"cc17910b91abb307\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"8e0ccf7792d14de7\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"746337004cb173bd\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"ccae0eda8a57e281\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"9bd6857fbc50213e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"0e0670b8bc513b9e\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"ffddc6941bdbdcb1\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"0bb88f8022ffc59e\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"21248f96d0f55151\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"40e69e063ad3d303\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"17bd02a41c5aa0df\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"a79c8f6be40e5540\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"a7308b65beb1c8b9\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"68befb730e740985\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c0f5541cd2989a78\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"c7a26aa7c244c7ad\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"06991bf2d37a098a\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"6691b65644180cd5\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"cc597704dfff5222\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"6e019661864596e9\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"d21d1226669572c0\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"b4b773671049b0ad\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"e6a79467d8443bf4\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"4b0e73fe5b6d1e94\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"6a6e69c1e30bcef3\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"44f9c4245ae6ed5e\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"0b50e2c928950b84\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"0372abf4e74d4378\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"b0f6173a6f4a0c2a\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"d3c60095cad975d8\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"d8039ee041b713bb\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"499989d5fe866474\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"6aa16c88a50513be\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"10205328f166c88c\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"bd07ad8d8712cb45\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"8943d87724fd55f2\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"4ab961dd14466b68\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"d9cb8694df92ff2b\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"200b9d93eebb6304\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"a2507d70fc6de154\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"4e061f2788607701\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"8841078f189db8c3\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"6cb83afab404d1a7\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"c6e9e4404c1d0fed\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"5ccfcb26492af9f8\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"e4ced37a88e283fa\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"be36d03a75f8cfce\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"96ed83cba918ed71\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"f16b464b3c4f772f\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"b69e384004976eba\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"a54cf5007b1574dc\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"ed93af5bd9c684c3\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"778f12bced6a3dc0\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"cdab03bbf677fac2\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"b1c3bc2a611c37e6\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"6fcc989b9a1c01d2\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"e13f3634d5be8c49\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"29bba836ac598cf0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"5e5a2c754758b43d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"4f81bf3e003b7bd9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"87cd9597bf3536a9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"2df91eb801b6869c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"9d36befaf8917997\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ccc79f7e414685a0\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"33d0a967efa4fa6c\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"5157a15b6be5cb83\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"563969c44959aa48\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"26380b47a8a6d1c9\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"a954bedf008f0cc2\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"2561caf9a8e791d9\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"15c5219a11e1c693\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"db4ed5e824ad8164\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"918d8b6837b9b195\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"d7e9b8e30faed1c5\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"5431feea5d39d656\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"cd410adcbde2debe\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"8b044a61d659635a\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"98134af7ee5d91c0\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"8fdf609323beceec\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"5e430b0f779d7681\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"9e8b0c010bf9a351\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"d984bc5371024c78\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"83a09ecffbfb5f63\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"f95dfdaefe4d71b7\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"d6cf4c96057c63fa\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"5c2cda8e27ad9539\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"ce697b614a72ae8e\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"e8e903960ad90d12\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"407837da1b08cbc2\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"6fc4db6cf0d15437\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"614228fb7a6074c8\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"ce8452d0290eb77c\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"aab4796202bbe4d4\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"685342f76558a4c6\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"2a5ad1ce3020b735\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"c8dfade4cf99291b\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ac53925bd7ba133d\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"2539b00f25c9b731\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"7feaad6b1f65e9b0\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"368120d4d56a996d\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"d871dad9e6dca9b1\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"8a3704023d33c028\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"14382d8ab041e02d\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"5d08dd6b29d9f836\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"5e90cf920278c78e\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"43d709b65129708e\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"99373d2643c951f0\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"e6621e4c2977e42c\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"02320a6077a4658b\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"8ffc94dc4fa18e18\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"e2f38259ce6c1c71\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"5c9ccce9a6214361\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"dfb7abe559289529\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"a7fa2a77ac5e275c\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"ad83ea3403ec7ef4\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"ddd0516d6c76c79b\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"27ded3ca5e4d9aaa\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"eeb511f0e2d3e78e\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"67c808c07e3b0546\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"685232ff5d71e6e9\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"123b66f8e54668fb\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"3395a43449551823\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"ba38a1beb3eb6368\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"4f6035663ac4dee2\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"007e5a23d3fcd08d\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"3ce4bb88b2269333\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"00a976e96692f169\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"d487255f08f9c484\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"8b19f038b6c74146\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"168a42b37f3de613\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"644109cae88e03b1\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"b02864f7b588aa6b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"df033fb8bbd4929d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"e5b93bd558416803\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"0a765d14125e1695\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"e9132d4d73fb26a6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"be825e216b64ded2\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"aed1191ee6f70d95\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"bf1fd1014d31c08a\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e788f02bcba5b290\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"04bd98e2bc4e2dd7\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"9249342932a9306c\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"78b435842d9dc993\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"88d63a7779d97ccb\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"817c0aab99b21d1e\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"970be22dfed14f96\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"ef49d89be07ad0b1\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"ef75a9be757a394c\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"eb33b149944b13b5\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"4f2fb26277b024f1\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"42aa7b260e10031c\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"cbe9c3d58b66467e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"7c313d3a076e67c4\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"ca0ee824844d04f4\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"dc35d8f5b292221c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"1dfef2efb3bf48d6\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"cf25aab3f6d530e5\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"41b6802439e132de\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"005ca2854309627a\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"7f55ba89f59c3edf\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"3134f19603a7829e\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"2eba0088eeeb5a2b\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"f3951c3564499d63\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"68a4eadd94496f6b\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"c78f1ab4c7e93750\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"bf1f245842ea24b4\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"98131c59735ad8ab\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"abdcbace90664e59\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"7cff6f45e4ff2d2b\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"8e8c3651aac829b4\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"32e8874d40837cd7\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"a2b50753bb3d3b02\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"4ff80d9f0c6c18a4\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"71556ef812ef8ca1\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"ef1b3b69202dbc6a\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"37e694bb6a84ddcc\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"6c961370ad7445a9\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"3c57e2dae695fda2\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"3f1cc36b3ef9ee7a\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"5d53bf63448d43be\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"d6fda21b00cce89d\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"be54d6c618794782\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"783de6ece6d61792\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"6dd60b64433c7f1e\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"25be582a5299231f\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"1ab58ab35472a2dc\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"b963338ee24c576f\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"cf7476e99c7f7cb8\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"e2fb312aa92ad0cc\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"e3e0d782bd8042de\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"6971ee43d008448a\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"17032194b2a72222\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"2c3e0f33f78b4a8f\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"80686d1709d560ed\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"2c3d8856c25fb50e\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"2dc5602afed17674\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"e867d28b45967841\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"f3c86a402fb74612\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"565bc6a1fc67695d\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"36254180178b184f\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f8a17c04e0989a5c\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"3a75bd681dda6825\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"36ccb4cec346c7ac\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"e88e44070ae06895\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"c5809ddb09f07738\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"2768c47b4f99ee58\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"160301e3ee668b75\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"ac31fbda0d668762\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"8baf1e9e2a349243\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"b5b37d0983d9b919\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"7b201a575f33c007\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"aa9c844bb3c5c113\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"6761e1471ceaa754\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"4b062ce55b01c32a\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"7bb11a5a45e0708f\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"43072aed2a9b2bcf\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"e6017e9eea795d91\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"ba5ac512c14a7b75\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"6c68fa85b424eab7\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"d8b6753d63938190\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"788b3475fb0544a5\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"25673a8fced59457\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"e8455c84d74b7f48\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"bdebd1511e1c2a22\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"30a0907832d51944\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"629b48db537a5dfe\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"10afed853e4df9fe\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"215a7c69dbbf85d7\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"eb472488c5013019\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"bb647c76c8d6fa9f\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"d7dc6cb298071224\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"fb1f1610c15a9b11\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"b3b051e5d6bd2c20\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"ef603ffa1a9083d7\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"162c69e0dc3fe470\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"c7e2b44691edc292\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"bebab12c25532a47\",\"/knowledge-medium/src/plugins/geo/index.js\":\"8c272e3ce45f2c7a\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"e0195630c0cf7f10\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"621339b2e54ba631\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"aa0cd890a41fbeac\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"8c42b9d86e5d2e30\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"9a3af195ffcfa14f\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"e35837a9c2a5bd28\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"7e382dbbfd0108cf\",\"/knowledge-medium/src/plugins/geo/query.js\":\"368595c0c13bed99\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"196be8ac1aa0a814\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"be513f7ea3abe559\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"1b8492b83cc34d8a\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"a8cb39c755c593d9\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"c5568821934b38f9\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"8245a675a3543b8e\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"eda0c0a43de29258\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"35c608be54c32983\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"fc05e7363c129f36\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"b17ffe0d6545760f\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"1ef0c7a6d8831441\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"32cf5ecfe61c8635\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"97a1fc79ded3a577\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"6adaf6e8ca6f1e2e\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"62d00929c534e0b4\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"fc6a54dfa9f5e24d\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"e49199c374d318f8\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"b6fb78696c2e6abf\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"9ee24d5c95986916\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"a6558394a6a7de64\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"9c18a7486ddeae8c\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"7c31489200dc075f\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"fc924badff9c98d0\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"06c0716dd4ae7018\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"0283405895743b61\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"be77a29a1d36941c\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"4e6a136a55175b82\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"25e760134248f3e6\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"ea49f0045e2145aa\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"acef12a968a7220e\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"77bf382a45dd3f24\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"e963f46492e7b136\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"72f1cbd1429e93c4\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"a67f3b55d21912ed\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"4e34995e8ffac6f6\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"ed774389a46122ed\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e34fda02c8624e84\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"3b09509512ed0f4a\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"7b830097b47507de\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"b228bdc4bd23232b\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"dd4677bba69f9b51\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"84c5dfeccdde1cc7\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"90e232159dc9acb0\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"962120ce076c016d\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"ef0c61bb41d856e4\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"1fb84e3fc20d5647\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"bc23b0fb65ac2d77\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"0d0db06540ec6c01\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"3bbdb600b2fc60be\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"12d050232c6c15a4\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"95d046ae7871c74f\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"cc9bdebb15f444c8\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"faf6971696603fbd\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"cd270f56135563a1\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"546a6b4df66263be\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"46e2c90c59b33d83\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"da71d6210080d180\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"5160946419753fea\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"43529b89adcf2b4d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"3e4d2325b08dce67\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"928bb0cb11d28340\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"7be07bb827f1482c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"94aa8304f6b7c481\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"a62eb7f3ab420761\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"c2f018a0da55b223\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"fb4c2f27ee64e695\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"b9f034a33a981f69\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"789109757d590618\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"435569498d943195\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"379fe5329a165d15\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"99b215b0543d9ee7\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"2c3c32a8b216d059\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"43e47c2eddf64a18\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"e85d3a3a5917f2cc\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"cba0f3ad6baa7a5e\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"8153af19378ad7cc\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"834a7a920d8ac071\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"da2f7640e2a3f631\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"ea58a440aa4ce49f\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"e8f0195c84bdf22f\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"98540a4d05837168\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"76c4d3ec0f95cdac\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"7000652e6a0b09b9\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"48dcc231728ea345\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"d2fca6fa7a84824f\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"e63373558c029bb3\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"31531e01609dc392\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"ebad85e6549c46ff\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"d539a341b9f1801a\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"945ce3426ae39d56\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"a0204d1760c8c5ed\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"2cb434a5c684c99f\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"c8b6a7e44026c4bb\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"7ebf6e34b6c76381\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"a81ea29ce77eefb5\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"8ca032b2d365e764\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"3828762e33932bd9\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"2e876be8de936836\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"5200afe78174b755\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"60fd9f636b83a9a3\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"c685c22ef9c051c1\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"f01f318a5bf6941f\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"02d37ac2ec087c20\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"ff753f8f40e99fb3\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"ac296c976d425a9f\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"a34f871e6e728653\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"97c4731e28643d8a\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"9e65ea70c2c0e1e8\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"97c5fede42db192e\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"8b18dbde494a1e98\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"1b53a03deb493193\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"cb5b4916dae9b375\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"070724fdd99d7c2d\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"2a3c954f43764481\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"9eba4f56a9ae4302\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"fed908052ad829bd\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"a4fa907f4abd09c7\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"5c108fb1606e9996\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"1358523f5a2aead0\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"a145db903c091440\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"7f6bf3155a17b508\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"9dd3811869d14377\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"3c1acc52c7e43bff\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"dd3976ff2176e023\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"c174f5602eca076a\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"ee27249a085fe342\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"30a3e19c922e1082\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"5b72a29c6847fc16\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"cddcc46891e57f75\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"714906bf32603dc4\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"1a51838e0d611ce4\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"648632d2638375a5\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"ceaddffe37df541d\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"fb22d81e048ca6e3\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"8e12e3b5b125917c\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"f8aa307cac1005de\",\"/knowledge-medium/src/plugins/recents/index.js\":\"ab199de8ce4e492f\",\"/knowledge-medium/src/plugins/recents/target.js\":\"963f8e50911772d1\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"f23db7dff6562134\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"3ce17dc4ef0797e5\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"f21ef6b9cf6e18d0\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"c1e0cd68f27e0aa8\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"29bda64a7f0527ff\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"7297252529e97501\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"b1b85c05054daa3d\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"e769137436a25cec\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"63c768f528c7f358\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"5c68d13bc4baf3fc\",\"/knowledge-medium/src/plugins/references/index.js\":\"10736768e4c22843\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"6315ad8566bb7982\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"48e7aff395b79619\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"4abe091461845349\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"ae01618b1e84ae02\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c9a4396a906aafbd\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"58f8335e904ca5cd\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"2789ac9e5075bcd4\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a08461455da47ba1\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"84084e29a7fcd314\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"987c96ac9e3802a6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"b1abb7d1b9393b60\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"6a5e0c694c8ab648\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"2be1689c2c5b2807\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"bf0180284b6a7b86\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"a0982d8748b2489d\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"bff272eda2e7e05b\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"f205297e4d1af57e\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"abd7fb5d0fba2f37\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"9928e119b1222e3e\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"15fb44df7d57bdf6\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"d0d43fe6404a1597\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"cf4c289067529363\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"38caf37c051dd94c\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"28812c301e74c672\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"c6155681e4b119bc\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"71ad9aeb877f2c42\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"11ec93398f2c8dce\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"ba45f0aa065c0965\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"d018884bef8649a5\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"0f6a1d1400410e73\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"d11dfb792bb81934\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"8479e899253852ea\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"e654d804d248718e\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"ec56d378363c70c5\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"85d22d2e511ab02a\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"83c8cfb50f256e97\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"8250742fc8b0ac12\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"6398fceb4d45b25f\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"3768ca7627dc58af\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"dea3513a74b8c5e6\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"5a5f892485814553\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"e239557734636e69\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"76f6ed8db4a89bc8\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"adc1efd730ad3cd2\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"bf155db09fcf6b30\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"dc393f45fb7091f1\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"b16e6428de68780c\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"6120e8be8034e7d7\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"8f32ed59ff2f02a8\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"b1b0e440f90b9773\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"5963ed37d2fb4633\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"dae51dfba0532363\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"bac7266ec27bf5bf\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"15ec4be4ab960c0a\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"6b7bcca432fa0040\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"f2826e102441de69\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"3cb19c214c0c418f\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"18e65d29b08dedb9\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"6b58804216d8c56a\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"e5bac957c045eff7\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"600077f148dbd80f\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"b8229d5ce323aeb2\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"5be1680feda627a2\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"be65cc0c0bd8e5ec\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"88f7078636e3a118\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"7d643ba936d85c74\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"f62eae9457af9fd5\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"56f311970b9bb9a0\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"addff0eff54a2bee\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"3c270d87d588e144\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"03b0bbed54d2e0d2\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"2ae922953b7b30a0\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"51d3799baf1501c7\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"23f7546b3bde3e26\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"7af9b9351fac443d\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"dd7f95b49d88dfcf\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"217dbfc50a0342a3\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"cd11521c9f958c6f\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"eb8fcd2e46405676\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"70a5a2a968afde7a\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"6452ccc5ce8ac951\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"dae6fef3fbb22fe1\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"32d85c1166afe9b0\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"10bdc6c7cb5c1a08\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"d687879638469ae2\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"804c9a8acd56696a\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"c85702949c8e27a4\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"7aaa307fcb394a83\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"d1280b56f733a028\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"5677eb5c936e4a9c\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"27624f8dcd721861\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"2a7a87cfe3247dca\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"489ab5e22c9510de\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"f1b140716cea053d\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"3a08f75aae81532b\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"1c88c633971b11e4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"a55031cebe780114\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"39d2ccca58edad26\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"d31799a4c4e6d8ba\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"4b74bd957685f929\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"d9107c2fb4e6a074\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"883271ee0f49cd25\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"6c4c75d7b7c8ff48\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"1a9e09ac150be85e\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"df97ddae70ee3a3d\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"d20d8962416502d5\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"f94995e29cd8356b\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"815451a4487e59b6\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"45c3f88dfe2bf700\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"46842311e6f0a7cc\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"f6286a7b8839fb30\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"1b1f6580556ec9ed\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"50fcedc4a1f87d23\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"a08146021a088934\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"110b81f01417a782\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"c89a350f904bd161\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"bac3b7a990ec3757\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"bc93e9cf62dda7ba\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"8f17881d5939b546\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"da2848e554c88f4e\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"bc359eee4e02a23d\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"a26d43630c8c5b51\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"badf19305f7d995b\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"86c1c9d72908edba\",\"/knowledge-medium/src/plugins/tables/index.js\":\"f5792c48eb7d74dc\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"3a0e8077fa1abbff\",\"/knowledge-medium/src/plugins/tables/model.js\":\"0be958f4156c752f\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"b522a8315fe06f0d\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"57ccb46d2686644f\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"902f585cc689549d\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"a7cf30261be23e6f\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"2bd03d551fb61aa3\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"af3b5b04bc3af08f\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"f5efe7fc779dcb08\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"bb5aae214dc34432\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"e0689b0e7efe3fa6\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"6184a1358358da25\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"86fb1fc9aec8c58a\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"6963f2f5d1676fb6\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"2002154fd1c9e2fa\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"60df40ab18221441\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"6ed43c1e5d514138\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"60fba2213003e42c\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"5d59a6b895154f76\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"ba145b8396f0a53e\",\"/knowledge-medium/src/plugins/todo/index.js\":\"026bcabde39249e4\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"eda99dfb20807960\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"9e4aa5519732df20\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"75c39bfd19f04c31\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"7c5b42f7a6412cf5\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"14ecf43198c58b77\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"41810f917dcc569b\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"b600f0aea52add9b\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"745d0f95df568a4a\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"c74bdc9af4bccad0\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"3ba50014b33e1182\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"35d7d8c5be6eb397\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"2217b499f3cfe5c7\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"a422a1e4fdc8ad6c\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"6a61912a20c317ff\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"22c3be72fdae97a9\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"9f256b731eb52765\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"afb808f990a9e863\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"8dc3e692537e3b69\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"a10103546f99983c\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"4a130c9c2f71d383\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"75cdb696d6ab7198\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"9f9ebf3a37552a5f\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"c377ab0a47b3321c\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"b68184b1cb96fd52\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"5c2be6cfc2d69f16\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"e888edc4b6426916\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"5f325caf6adde7df\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"d3f1fca9facf85a2\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"23824db3ef00a279\",\"/knowledge-medium/src/registerServiceWorker.js\":\"f058eba1ed9015a5\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"ad1769e66fc2c559\",\"/knowledge-medium/src/services/accountSession.js\":\"577705e5ff7cc8e0\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"ef431019371d8ba6\",\"/knowledge-medium/src/services/authStorage.js\":\"e68ab3588e45873f\",\"/knowledge-medium/src/services/powersync.js\":\"a64b19fffd6fefc5\",\"/knowledge-medium/src/services/supabase.js\":\"d401a0709044336a\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"31e797a9c775e192\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"858019b547352d4e\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"232392afb9962911\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"ab9a1e38c4f98b53\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"1c0466062b68b1ff\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"7ae34cf120719f57\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"fb1623627d98a537\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"f81296154c40de95\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"7e692dca99638448\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"d1f6c8778da92ffb\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"fce202990e7311b1\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"f2b9d6400ce0a400\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"35e10ef92b4f25e3\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"ff603ae752a1a186\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"23c730554f23b18c\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"3de72c820f077a41\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"abab5378421d1502\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"15dd83bce093c659\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"debda6771d3b6c6f\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"f81f9c7b2a270d44\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"a46d0223e6648bc0\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"ee043c2746367eba\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"bd43e5394bd10b99\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"83e40f11bd0516f3\",\"/knowledge-medium/src/shortcuts/types.js\":\"965bcc96853b8184\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"c7a7e71032174d9a\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"984b6d9322203b21\",\"/knowledge-medium/src/shortcuts/utils.js\":\"857194a300ea4584\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"671c92dca4b7652a\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"bc749a9f55e320ad\",\"/knowledge-medium/src/sync/byteTransform.js\":\"d87d5d9f5a843b3e\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"717f97e945bea0d7\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"4ff89b4d5e4c0785\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"1c3f36e6ad08f626\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"004fc852c7f1c5fb\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"0b1426fae1dd18e4\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"71c640180ab932f0\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"7d318952c5a506a9\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"3107d72853609225\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"e928ead6f8bad93f\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"a74165ec792ef0af\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"6a01b3544238299d\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"27e15257eff78393\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"a08abdaa755851f7\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"3fc325e78fac4f6b\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"db22da4beecebf60\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"5eb8eaa37acbe746\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"09789883098a9868\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"c09ddee29db10c6b\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"54bbb7ce875337f0\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"e098678ffcac7e4e\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"bffbe81a9d61f9a4\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"5253f3db13709987\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"a29dc13430746b2a\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"9d7fbfc9ec044696\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"6d7a4c2d0481cbdc\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"0e588af5e732389f\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"acda6dae1068e434\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"21c1e86786d059d3\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"0aa11cecbc870ec2\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"420bf277d2aa6560\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"bd3f8f166ea78ef4\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"b6e2a296baa7ba0f\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"1164eadc58c06e71\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"2a88568c7fe2ab24\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"2d807b3f6fc980e5\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"28e741c725ceba51\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"10c5b8205e9a1d11\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"a19a71a292b8c4e1\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"359cc9d6cd0c1e34\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"30ec70bc10e39dd1\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"19d7d914e62d3e5c\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"68fdbf5e6a10b0fa\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"cde83c4bfcc377da\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"eca83a3003a3d1c2\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"bffc6da541002c2a\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"7d2893ab637451d5\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"aa2cd0d970012395\",\"/knowledge-medium/src/sync/transform.js\":\"ac65fdc8b9c39e67\",\"/knowledge-medium/src/themeBootDefaults.js\":\"4259156dc24170d2\",\"/knowledge-medium/src/types.js\":\"71e27af828c6a5ec\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"1a35784d07a26b9b\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"bee94d0331da3e40\",\"/knowledge-medium/src/utils/array.js\":\"f312e4df57ab4929\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"e44687da57b2a8f8\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"a3173d76b99b3365\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"a21d1c3df4b0ed06\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"93f1e992700ac810\",\"/knowledge-medium/src/utils/callbackSet.js\":\"aabca10a7a76db5c\",\"/knowledge-medium/src/utils/clientId.js\":\"44d80c5003b1afa2\",\"/knowledge-medium/src/utils/codemirror.js\":\"97c7172a65b54365\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"904fca45223db473\",\"/knowledge-medium/src/utils/copy.js\":\"7e1bf638b48f64a4\",\"/knowledge-medium/src/utils/crc32.js\":\"75cdb4b02ec4448c\",\"/knowledge-medium/src/utils/dailyPage.js\":\"527487450cb06c9f\",\"/knowledge-medium/src/utils/dbForensics.js\":\"7b4375ee824ab956\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"a0bbdab46062b031\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"fc9f3cc6a04475ea\",\"/knowledge-medium/src/utils/dialogs.js\":\"c3c0bad2b89adce1\",\"/knowledge-medium/src/utils/dom.js\":\"3f687936a60baea3\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"d951b155d81a1710\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"e7ee2a23589dd3c5\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"39a0f91da48a4927\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"d9365083515b896c\",\"/knowledge-medium/src/utils/flipSlide.js\":\"18b22c8d41563ffb\",\"/knowledge-medium/src/utils/fnv1a.js\":\"4cea82d1f8c8605f\",\"/knowledge-medium/src/utils/formatBytes.js\":\"a65463d21193eaad\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"72ef41c602ec9f52\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"64179c013a38637c\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"b57dead49b6117c6\",\"/knowledge-medium/src/utils/importFile.js\":\"4d62dc95e992d8d3\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"50607636388649cc\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"0a822647d8aea2b0\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"982e8bffe571a0d5\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"c53a1c5232b6ad16\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"c4a65a84dbddbae8\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"8aaff6bf39698a18\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"e5611b0085960383\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"555deee11a216cca\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"ac8117ccfde6f86a\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"e097225416ecf830\",\"/knowledge-medium/src/utils/markdownParser.js\":\"26cdd3bf116a1f47\",\"/knowledge-medium/src/utils/memoize.js\":\"5eeb99b1bea22c86\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"1fcc18ce708a8b80\",\"/knowledge-medium/src/utils/nameList.js\":\"e7d9c95adac275ae\",\"/knowledge-medium/src/utils/navigation.js\":\"3e49a550b0ab46cf\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"702c5c835bf018dc\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"afc61f4fb063084e\",\"/knowledge-medium/src/utils/panelClearance.js\":\"af9b06c6343e19f4\",\"/knowledge-medium/src/utils/panelHistory.js\":\"13c07ac0f5509b0e\",\"/knowledge-medium/src/utils/panelLanes.js\":\"8a9a7d032aaef30f\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"d683fa772b711ca0\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"00f2caf574c577d3\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"e12817bc98d0ee7b\",\"/knowledge-medium/src/utils/platform.js\":\"4ef6d3ad0763a529\",\"/knowledge-medium/src/utils/pluralize.js\":\"787b93ada5f50532\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"f0370a002fd9fd25\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"8f6375127af86f1c\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"7e89c13f794efa59\",\"/knowledge-medium/src/utils/react.js\":\"f917c37d46cb5408\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"b16584c70535c620\",\"/knowledge-medium/src/utils/relativeDate.js\":\"93638c8c9ad42d03\",\"/knowledge-medium/src/utils/relativeTime.js\":\"940bd3e910d970fb\",\"/knowledge-medium/src/utils/renderScope.js\":\"59179f0b78cee98a\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"6407e8a7e7b0ce26\",\"/knowledge-medium/src/utils/routing.js\":\"b76982273e611b69\",\"/knowledge-medium/src/utils/safeMode.js\":\"3e72d85bcd7ea38b\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"e7f6ca1af2f3b866\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"1536c976f6b8b57a\",\"/knowledge-medium/src/utils/selection.js\":\"eefbcf3dbdfaea0f\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"0360a05d79bc8747\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"4669ff931ffe8132\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"3904ca51f3396236\",\"/knowledge-medium/src/utils/state.js\":\"08ed38ea42c56298\",\"/knowledge-medium/src/utils/string.js\":\"7f33bcd60c42f9a9\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"40e30c75aba4e3ac\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"ec54a2ab044a24aa\",\"/knowledge-medium/src/utils/toast.js\":\"3aaa55b7e9957a4c\",\"/knowledge-medium/src/utils/toggleStore.js\":\"cdfcf77e7795d166\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"292aeb49d9a572b7\",\"/knowledge-medium/src/utils/userActivity.js\":\"248389a9a38897d4\",\"/knowledge-medium/src/utils/viewTransition.js\":\"c2507ea6ec02e095\",\"/knowledge-medium/src/utils/viewport.js\":\"18d73354cd71b43e\",\"/knowledge-medium/src/utils/webLock.js\":\"a95669cec3e9aab0\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"9d014a06c638541a\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"b4786a1b228b6c84\",\"/knowledge-medium/src/utils/zipArchive.js\":\"5e4af990f4479856\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"d0bdc76f7778b321\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"b3c421c108870446\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"5e3e95d7ce44bcb7\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"efd64ecf94b72a47\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"29873a4f4b04715c\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"09c91a0e330172a6\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"b51ea4c56b48898d\",\"/knowledge-medium/src/vendor/react-dom.js\":\"f4d759ca5480f9d0\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"65d52680e73b2988\",\"/knowledge-medium/src/vendor/react.js\":\"71d32c3e1261f3eb\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "8723a61482a8-1bdb39ad",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"7469a3a710e7e876\",\"/knowledge-medium/index.html\":\"7469a3a710e7e876\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-BsxHPrpJ.js\":\"c5cae5a74fe2c575\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"8ba3eadbd54a80ee\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BXEQBqSO.js\":\"d6bd7e02bd265bb4\",\"/knowledge-medium/chunks/FacadeVFS-BfqD0DdZ.js\":\"641bb9fe644d2906\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Xw8YmWCo.js\":\"edd7c374dda80bcf\",\"/knowledge-medium/chunks/MemoryVFS-cE-lYslK.js\":\"e524cd8aa9283c61\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-LzjO1t79.js\":\"92b48b252d2a108c\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DtgxEPwt.js\":\"a016523249030b22\",\"/knowledge-medium/chunks/Preview-B32F-NzB.js\":\"497754d0f9111bcf\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-CgBslRE6.js\":\"3747adb829585ffb\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-CsUW7N_5.js\":\"39ab057cd7ea6fba\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-Cx2oq2le.js\":\"b504ffe95aa2e24a\",\"/knowledge-medium/chunks/freezeExtensionImports-BjpmAix8.js\":\"3e6447b193778412\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-7985RX-r.js\":\"c51312efcbeafda3\",\"/knowledge-medium/chunks/react-BWx9Lugt.js\":\"7e16a7a77e5c7c65\",\"/knowledge-medium/chunks/react-BYfzAnNy.js\":\"9fe8c903670cab3c\",\"/knowledge-medium/chunks/react-BeXAmEJz.js\":\"25f2025ec0f8616d\",\"/knowledge-medium/chunks/react-CUq5As0o.js\":\"d81c2f437a0793c9\",\"/knowledge-medium/chunks/react-CVsa23hM.js\":\"e2313448dd1f9d89\",\"/knowledge-medium/chunks/react-DMOHOTuU.js\":\"a853dc96a931f5f2\",\"/knowledge-medium/chunks/react-DSkvA3qb.js\":\"2f9399f1c93d4201\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DGrGKia5.js\":\"fe512788885648a6\",\"/knowledge-medium/chunks/react-dom-server.browser.production-D_Rm6a-t.js\":\"b0ab41d90958790d\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BtsBMB-Q.js\":\"2eddcfafd3d30b01\",\"/knowledge-medium/chunks/server.browser-DR_tLCJs.js\":\"8cc4f81ec39ee92b\",\"/knowledge-medium/chunks/textarea-B64gqNWR.js\":\"4ac3327e614b16d2\",\"/knowledge-medium/chunks/ui-gJ2qtsnl.js\":\"e85ececf80c1eb51\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"3ed2f9e2fd394b2d\",\"/knowledge-medium/src/appUpdate.js\":\"f85955d948768df1\",\"/knowledge-medium/src/appVersion.js\":\"561efae7ab9248df\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"20a887a2f412010d\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"e8bccd59cf08f0b7\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"3136d6af554d70cd\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"1675ed9541e0eef9\",\"/knowledge-medium/src/components/BlockComponent.js\":\"f535a674a7decacf\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"7f076ba1977684cd\",\"/knowledge-medium/src/components/BlockEditor.js\":\"f4aa2bcba6892028\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"f9aafc6787f3da57\",\"/knowledge-medium/src/components/BlockProperties.js\":\"8574c278e6ecad32\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"6d74082e54bfe900\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"659ab354db021a41\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"ae7200630902ef4f\",\"/knowledge-medium/src/components/DividerHandle.js\":\"1d0f23287133e4ce\",\"/knowledge-medium/src/components/DraftEditor.js\":\"6a59105e884a91fe\",\"/knowledge-medium/src/components/GutterPill.js\":\"877ba2e1d2d9abe3\",\"/knowledge-medium/src/components/Header.js\":\"fed058071874b43b\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"1818d8a5bb05d5e7\",\"/knowledge-medium/src/components/Login.js\":\"a01b2e47672979e4\",\"/knowledge-medium/src/components/SourceReview.js\":\"ca2fc6c7bd68a70e\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"da776a98fc736001\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"15eae384df34d2bf\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"4501601d444f8abe\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"3f7dd35cc5e468f0\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"b064d3f8c79b4841\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"b6051bafc58c7c84\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"77ced2437b056515\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"bb924dfa5d8371fd\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"20602f323c7e00e9\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"f04304773e30b511\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"14f074fbc5fcc369\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"e2c7acd2519b732b\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"fc953a9aea0f1258\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"b5cd25de2022181e\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"d5a99cbc038fdd12\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"f5753cd822781c4e\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"0e99897eff78aa40\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"754eab02e106e460\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"8f176e208f7408c9\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"d0fbd7d2e4a8c1f9\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"38c73c2d00c27a82\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"5a98d7e8c9f84e1a\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"44651e496698dd28\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"8ffcb843d38bc7ff\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"b6f3abf35c7b30f1\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"28a0fd313616c9eb\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"4fa5b209528b03c2\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"b2292205edc8eabf\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"3a45ed5cb0074b41\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"ecda6437255456c2\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"d13bd481531c8745\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"2c50e97c0000d20e\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"e60f79ddf57b1291\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"e01c9c2d87df73af\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"ab4ebb7990a55eb0\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"6ba360f7c33a1e91\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"15fbdee0eba9ee61\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"e1198741543037f7\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"39c875d0a5517fe5\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"60f99c86e077e9fb\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"fab5a58e6fd2498b\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"e69d4e1b287da30d\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"955ac88203e8771e\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"9674d4f77fc95829\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"2f276530880f7811\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"0a63acbc5dab7833\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"96ec37e18ed5d7d7\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"9d9dd630ca3b32b0\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"3582b54b7880cd93\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"4ceffd68069b1790\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"186fa86f58811bb1\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"aaffbe8cb81fc970\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"ec945b96f8db1b3f\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"e81b14f4cdd8817c\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"f5034160d864d5bf\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"903cdd563df94ed8\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"0904d1f33776137f\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"1a4b6d23dc32e9c0\",\"/knowledge-medium/src/components/ui/button.js\":\"06b24a6c40bb76af\",\"/knowledge-medium/src/components/ui/card.js\":\"ba0dd0cd6e6b83db\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"59051dd7ec9f3cc7\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"cb77a719c0a86704\",\"/knowledge-medium/src/components/ui/command.js\":\"45da051463c93f07\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"ef4676b5629f451e\",\"/knowledge-medium/src/components/ui/dialog.js\":\"909f57635764f4ff\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"235e508cee1f2f5b\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"712bf12295a3d757\",\"/knowledge-medium/src/components/ui/index.js\":\"963ab40d9ac9ff27\",\"/knowledge-medium/src/components/ui/input.js\":\"f8b2db7ea9777640\",\"/knowledge-medium/src/components/ui/kbd.js\":\"6a1a0e3606a8b896\",\"/knowledge-medium/src/components/ui/label.js\":\"9c865b6d71267a62\",\"/knowledge-medium/src/components/ui/textarea.js\":\"6228015d15ce3e13\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"b1af998af06fc8fc\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"e91954ac72f77f12\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"b803ff3058fbf3fb\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"42d09cc28078f228\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"21d28ab84dcd7ff9\",\"/knowledge-medium/src/components/util/error.js\":\"579b7dba09acbeb5\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"4a727ba1a99c9309\",\"/knowledge-medium/src/components/util/suspense.js\":\"66785d84d53c7521\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"8b6d3df04325601a\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"acedd54ed9b6965f\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"a91c6db6cd5ebaa6\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"0459d255dc213c95\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"dbcaee1119ebb098\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"416838f9f14a885b\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"e2d3b8bfa2cb9b48\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"5d9e6f45962375a5\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"b8f71b293f962028\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"3605d2e3e94598fd\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"48d411fd3ddf8927\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"49e3025588a4d44e\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"ab5ab965f26e4f0f\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"22b3b2bed39b4061\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"925124b852fd0d00\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"a6b6cabc2f79a777\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"493f31eaf9bd1bc8\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"736189499c0de9dc\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"036bae4a912a7671\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"051d26dc2a4ebc8a\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"4464559a5947ee76\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"fa8ae03da9aad4da\",\"/knowledge-medium/src/context/block.js\":\"fe312433dc561911\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"294f2d53c0dd9d07\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"a938234c9c903ef6\",\"/knowledge-medium/src/context/repo.js\":\"2706ec82dd1e757e\",\"/knowledge-medium/src/data/aliasClaim.js\":\"15ff1b86aba27fd2\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"6fcbca64e34bfd69\",\"/knowledge-medium/src/data/api/blockData.js\":\"3d83859bc7d73765\",\"/knowledge-medium/src/data/api/blockType.js\":\"50afe87b5a89c423\",\"/knowledge-medium/src/data/api/changeScope.js\":\"27153ec891540f7e\",\"/knowledge-medium/src/data/api/codecs.js\":\"29d2e476d90ead03\",\"/knowledge-medium/src/data/api/derivedData.js\":\"90fa2e444aa75f90\",\"/knowledge-medium/src/data/api/errors.js\":\"27ce62c5bb5ff583\",\"/knowledge-medium/src/data/api/events.js\":\"ba2470572b9d1de6\",\"/knowledge-medium/src/data/api/handle.js\":\"3dec319b58903cf5\",\"/knowledge-medium/src/data/api/index.js\":\"2bd4e94fdd28746a\",\"/knowledge-medium/src/data/api/mutator.js\":\"dd81a191e0a4d66b\",\"/knowledge-medium/src/data/api/processor.js\":\"71c08350f1e067e9\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"d0815609404ec900\",\"/knowledge-medium/src/data/api/query.js\":\"812da8acc5688b19\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"dabbbb525a33ecb9\",\"/knowledge-medium/src/data/api/schema.js\":\"3dec319b58903cf5\",\"/knowledge-medium/src/data/api/tx.js\":\"3dec319b58903cf5\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"c4831af0a8b6b073\",\"/knowledge-medium/src/data/api/user.js\":\"0486e0670d99335f\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"8e2e98613e02b277\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"95724520cc522ceb\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"051c0954e9a02faf\",\"/knowledge-medium/src/data/block.js\":\"937f04f3d4be0418\",\"/knowledge-medium/src/data/blockCache.js\":\"89b3d3d95bbef866\",\"/knowledge-medium/src/data/blockId.js\":\"8bd6b8bbf8686d7e\",\"/knowledge-medium/src/data/blockLiveness.js\":\"baf96952ca2d2863\",\"/knowledge-medium/src/data/blockMerge.js\":\"5c44413033056175\",\"/knowledge-medium/src/data/blockSchema.js\":\"be3815c2bd99a131\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"1d6dc13b134fb572\",\"/knowledge-medium/src/data/blockTypes.js\":\"b4a660ab0637785c\",\"/knowledge-medium/src/data/childrenView.js\":\"128e540a7aa76d66\",\"/knowledge-medium/src/data/clientContext.js\":\"3561d0e6a211d098\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"d4ebfe9766d56a92\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"71a554ba4c855d14\",\"/knowledge-medium/src/data/derivedIds.js\":\"57159d448ddfca59\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"e634364c626faefe\",\"/knowledge-medium/src/data/facetBridge.js\":\"5d2f0c28581464af\",\"/knowledge-medium/src/data/facets.js\":\"529b5799172c537d\",\"/knowledge-medium/src/data/globalState.js\":\"fbb52822ba7efd57\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"2b79067b93bac193\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"ea6dc0d4fa4c3615\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"bdf65ec50cdd2b34\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"49c55245fad0676c\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"76c072655a8cc585\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"e27ec971b2f4c64c\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"11fce6b1b4c417b0\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"64296ed42ab75916\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"17e5949b765a2834\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"45b0d988dc79f30e\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"0351183d93f6a93b\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"0519a577073bd198\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"4090e08ebbff33da\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"72be55dee4920996\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"49efbc746fca2503\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"5ba048597afb0196\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"5705549b001085c2\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"b8712b775b34b212\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"134c61884ae8928f\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"d8071f36eb51cf3c\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"4888be3063de9cd7\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"af570c3161c823b5\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"027ae98ef6627c4a\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"cc5c8bc892927930\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"60355de423edd57f\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"a6cedc9003263428\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"9f9167ab7e9a459b\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"3243dd2e8187f1d0\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"c1a770e1a2b0ce25\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"413db46b3a1efd5c\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"b7e159d0cc6e1332\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"cf31951f570a7bf6\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"630aca810af53384\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"1b2119580f0f3610\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"8e852f738b05996e\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"d8e056d9643e16f0\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"e43d58be997cdf55\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"50a970a81d846916\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"0a343451a4cbfc6e\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"932e3afdbc2ace35\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"ea3a480789b243e6\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"9c1416b0ba3d2d53\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"bec79bfea73cfbc8\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"266dfac2c0ff832e\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"375a4d7ef788d399\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"c42840a4836956dd\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"288fedfe45202134\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"3908394918a5bffa\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"549acb3ea6fe3cb5\",\"/knowledge-medium/src/data/invalidation.js\":\"9df87db10d4ae7b6\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"e3f700f273c3f59e\",\"/knowledge-medium/src/data/kernelPage.js\":\"9d4cf3d76609e247\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"034e8e76126924c4\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"fb4e0a23d0c00101\",\"/knowledge-medium/src/data/localDbStorage.js\":\"19cbaba05b8592e0\",\"/knowledge-medium/src/data/localDbVfs.js\":\"7ca8998c4f53c20b\",\"/knowledge-medium/src/data/localSchema.js\":\"ebf610ef864e6d22\",\"/knowledge-medium/src/data/maintenance.js\":\"7287dce2224862f8\",\"/knowledge-medium/src/data/mergeProperties.js\":\"f2fa48fbca6a9430\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"a7a06d7e480f4fea\",\"/knowledge-medium/src/data/migrationsPage.js\":\"c17df2cc38fed10b\",\"/knowledge-medium/src/data/mutators.js\":\"98e4ad655d850c65\",\"/knowledge-medium/src/data/orderKey.js\":\"0288389906415ea9\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"683d3cf984e2b9fb\",\"/knowledge-medium/src/data/outlineSurface.js\":\"52dc39c77c12cbb4\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"65255ad16497d99a\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"0de34e6e894409d8\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"23bf241b9a5974dd\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"602d86bfcf1697e8\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"f1ddd474a72a6b7b\",\"/knowledge-medium/src/data/properties.js\":\"bd882a39e29b52a1\",\"/knowledge-medium/src/data/propertiesPage.js\":\"e232556e3bc67f72\",\"/knowledge-medium/src/data/propertyChildren.js\":\"6baa1cf8f1a85e6b\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"6df23647741a27fe\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"00da9294b14c55d4\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"e90f3ff27d24fc50\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"249760cf8efc3b17\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"6b342e7c6f714868\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"f92fc2e569a542da\",\"/knowledge-medium/src/data/propertySeeds.js\":\"176d787b626f7704\",\"/knowledge-medium/src/data/recentsPage.js\":\"66458480641871a5\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"a09f41da340bc8da\",\"/knowledge-medium/src/data/referenceBlock.js\":\"4c9698b62d70446d\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"f5f53ab3f0c601bf\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"13e5106b12885697\",\"/knowledge-medium/src/data/repo.js\":\"654c9f584d09751c\",\"/knowledge-medium/src/data/repoProvider.js\":\"2b3beae8d08766f6\",\"/knowledge-medium/src/data/rowProperty.js\":\"02cfdadddbbdb102\",\"/knowledge-medium/src/data/searchFilter.js\":\"1bc70b3f58b099eb\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"36da23f9652a85aa\",\"/knowledge-medium/src/data/stateBlocks.js\":\"bd9a671f2192f0a4\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"1521d571b87c29aa\",\"/knowledge-medium/src/data/structuralInsert.js\":\"bdd47d16a604f107\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"73ec82c66c7edf93\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"0d294fd33ceb21a8\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"9a3fdd873d9d402a\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"3df8d4513e89d739\",\"/knowledge-medium/src/data/targets.js\":\"1d7e39ff2bbcb780\",\"/knowledge-medium/src/data/typeColors.js\":\"7813c1b50f52d5b9\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"3dffb53b2c1e644c\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"4a9c604e3d693d75\",\"/knowledge-medium/src/data/typeExtraction.js\":\"e303c2f2f9b743ba\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"f9a8a33ef4f7c3b8\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"4005a3604e56713b\",\"/knowledge-medium/src/data/typeSeeds.js\":\"62dafb5934b89952\",\"/knowledge-medium/src/data/typeTagger.js\":\"d09198015eb8cbe2\",\"/knowledge-medium/src/data/typedRecords.js\":\"51b55039791f42fa\",\"/knowledge-medium/src/data/typesPage.js\":\"ab8fb0061d7fab9c\",\"/knowledge-medium/src/data/userPrefs.js\":\"40dc6fd1614b3583\",\"/knowledge-medium/src/data/userSchemasService.js\":\"346802f4f00bdfa9\",\"/knowledge-medium/src/data/userTypesService.js\":\"103ebdfa2c331cde\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"db37d207be4d580f\",\"/knowledge-medium/src/data/visibleChildren.js\":\"48de8d632e86c8f5\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"233c09a3e0a38c78\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"4f8429b482cb4d28\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"8ff79c54d137b9ee\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"92937037271f0b8b\",\"/knowledge-medium/src/data/workspaces.js\":\"c4b1c04b7910db13\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"d2ddf23492ef34ca\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"6a47ec9d82aaff22\",\"/knowledge-medium/src/editor/atTrigger.js\":\"fa5b7072b20b2593\",\"/knowledge-medium/src/editor/autocomplete.js\":\"50096a5d83fd850a\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"c5de59a7031df4eb\",\"/knowledge-medium/src/editor/contentFlush.js\":\"0cad828a18aa479a\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"515e791c5cd2d644\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"d7d8863db70db203\",\"/knowledge-medium/src/editor/insertImage.js\":\"6f0d800ba32a4391\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"0a9af6b1d1238e15\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"852f6aa73d618f1e\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"e9219c7557bbea19\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"2aeccd5228248265\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"a127c84799c87c2f\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"a5b758de36a3ee1f\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"253c728614c2703c\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"8f793b54881db7d4\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"175344b165378bab\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"ab676dc2226a66b3\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"bdb5d1e6a92a1641\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"949268cbc4ebc1c3\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"2f69977476560cfa\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"8e32a8da188d084a\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"cf730446506185d0\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"3e513aa08d093df4\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"bd419bc5d88dcdb3\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"a1f9551b998afc37\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"39e5ab0dd49c2f8d\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"b685a229ec04627e\",\"/knowledge-medium/src/extensions/core.js\":\"638161f2869ccd9d\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"4581d78061477679\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"a8dce3677e44ecf1\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"1c902fc79902d6b9\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"5bf3910d9f73bf65\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"79de4ced7febeb1c\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"3d23f3d3efd2675b\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"3b29f3d6c5e7a355\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"96cd45e094fdfd45\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"2ece47595702fb67\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"aafe2ada375bf84d\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"96a774a613113ae8\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"90800261e9ae126e\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"afb68a578edbb35f\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"9815ab02c87a8a3b\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"22327e62dca2690f\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"5b64abfd8e04430e\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"446ed25210e4969c\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"0f021ab56e85870c\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"0aa2d88f8f177d40\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"52e6e7f486c402b5\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"14c1d88a8bb1ed59\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"c6a5d8048a471d6c\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"1f0b5c2caac95447\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"714fbea46fad16f5\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"214926bcf94f6048\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"0eee528e843647dc\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"72950a4adf5a0437\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"6ba767268554cca5\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"a5ec215c149e80f9\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"2fd1df83327a3c03\",\"/knowledge-medium/src/facets/facet.js\":\"85bf57743bdb2693\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"34ed3aa127145646\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"17d7b5c6558850ea\",\"/knowledge-medium/src/facets/togglable.js\":\"81ae6752c55748e9\",\"/knowledge-medium/src/facets/variantFacet.js\":\"4d85f5b20ebc25dc\",\"/knowledge-medium/src/facets/verbFacet.js\":\"629d9b5e1137d851\",\"/knowledge-medium/src/hooks/block.js\":\"c1379e5b96b271a4\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"8c64d72da52346a4\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"0ab1211b7fe55be9\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"bbe6ad6e4f4bbfdb\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"3100c00af540ced8\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"101286d5943c410b\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"2684bcdfae4fd496\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"26c0eaae4525c449\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"5beccb916f9c0bf7\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"f01f5427f26d638f\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"bc41c286df5a420c\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"c99e4226c0baada0\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"bba731472f401f8f\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"f0c655f8818f9633\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"a19d3ef72bbd089e\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"79be1006ca6a1c59\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"ea3a44739b0162d9\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"d1e0b77cf8d7203f\",\"/knowledge-medium/src/lib/utils.js\":\"f83cf2c8df42b132\",\"/knowledge-medium/src/main.js\":\"1563da4d2283e0b8\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"e9ff08939eb1e1bd\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"5e7e3f1d28fda265\",\"/knowledge-medium/src/markdown/context.js\":\"988e1ac689c6ba17\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"a500a9e8c3e87b38\",\"/knowledge-medium/src/markdown/extensions.js\":\"5bea6df8306c5d2b\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"ab7ed64acf3576d1\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"94eb0e461bbb52bb\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"b40c10e5b9770642\",\"/knowledge-medium/src/minimal-editor.js\":\"317a412e745316dc\",\"/knowledge-medium/src/paste/armedCut.js\":\"f337df49b1b1457f\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"5c700f15a2019933\",\"/knowledge-medium/src/paste/clipboard.js\":\"9cc28100ff79ed13\",\"/knowledge-medium/src/paste/decision.js\":\"829039a69e2e9aeb\",\"/knowledge-medium/src/paste/operations.js\":\"395edb09aa9cc624\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"c262725e045593db\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"631e2a24c58db974\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"c9c1c1f6c855416c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"cd748e0a7ecc9db0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"757736f20ece5612\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"e3bb33477c2020c7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"452d590cbec85db5\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"f27974d590bf13b5\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"34fd6f113b70251e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"49f3726c59cc2ecb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e69ff5dcdb4965b2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"5403fae49771d4fa\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8c01d9c4dcf29893\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"7ff3fbcf991171b9\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"6018770ae571fabe\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"be1e59367579c467\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"de00c83ed7709047\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"832518ad8f385b5f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"505b49b9a958f9f0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"4deb2cce917d814c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"db467278c69bcb8a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"fcdf21cfe8f0266a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"94ac1ef10b6e3140\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"2e921772cea34b54\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"53843e6de500225a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"366cf555498a87b0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"dc00acae273f9d32\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"dbdbea92489fbefb\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"3ecedc17f80aeffc\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"0c83a000168e62a8\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"61296bfdffdad8a0\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"a5c380ec7f823370\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"6d40d8f97dbebd18\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"ff047566e6b579df\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"ad8cf3d380c7e0a0\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"838f1f53743b5a59\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"ba0d6233baa35786\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"63d74afa276ffe9c\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"9ca03bea99eec3e9\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"3bb6167ad324d8e9\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"9c7fcd4e3757f4db\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"d3aeb698adc17595\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"4e203b07de6968d4\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"9d7c8a61c786c988\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"5902554606b9b3a3\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"9347efa0505a118d\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"556256b4ec1ddd3f\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"5ed9b82fa7524481\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"3fa6179893f203f2\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"e7d5d71241fbede4\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"4e1133b97abb7abc\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"13c519f0aac07868\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"f92dd022d8b6bfe8\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"474a21068bb26457\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"35eb83238b30c7c3\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"6146ac0ff9ebbe10\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"927233f88333b9fc\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"95e51faeca4d3d1e\",\"/knowledge-medium/src/plugins/alias/index.js\":\"f75e92c0d0614513\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"fc6a337a2828e009\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"6ef6e0b18826df94\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"f6211e9f963913d4\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"1dec97638f78f2db\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"051823605ee89fa9\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"d0ac40f45e3db76e\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"38224ed3184baeb6\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"727624ba76371b9f\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"5bc8952eb8976842\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"a62fb2067149f1b7\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"bd8a92fae87e5b31\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"e3e8dcf35cc12a89\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"8a2639cf78cc6525\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"76e6ce7ce054dc6c\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"8ccb25371adf89dd\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"aa8b5d86bfe31e11\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"80b11cc6eb436208\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"79d632900c2364c9\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"b30bfaf336d88152\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"4302d42a5a647fe4\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"d7d356231dc89031\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"dffe831a9b25473c\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"e297714097a2b52d\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"3c70c3a3112b0b1c\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"e983c43d4b10c471\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"e945501a7cf3b5dc\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"812a100963c65ebb\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"8b46e83f9d40824e\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"a177ba8efad03a69\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"302dc4e86093a89a\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"80193b980559bd08\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"90173303f167a68e\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"d929eed63c33547a\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"c7785a1933bd8dc8\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"c500622d9bf3ac12\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"64e8fc58fefdeb4b\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"63095c0755527b19\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"1452af55e42dc9ee\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"29d616f2f27c3900\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"2d0a6c558b87a074\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"d6da0cec29a555e1\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"c3919de6fc9bffee\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"2978c5c906329218\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"813d43ed3ff0d1f5\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"774e8fb4132cc859\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"547c332d8b84950c\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"d37e70b46aac7dce\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"1afead193f693efb\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"42fb6aac4d0708ab\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"8111beddb7cab676\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"7a4449f316d3237a\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"12764bd81f18a22f\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"df75b3aecf017f69\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"4ae7182c8fc2f03b\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"d034c467302039ba\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"4472a29ad1279b0a\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"9b3d6cf1448f7583\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"d48cf34db1790958\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"b6e139ddaa40c80d\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"83cc3a9adbbe0b46\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"9c4c8161f0f6f11d\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"5d41179cd5362094\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"d4454ce785a7d4c3\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"016c4b4779c22748\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"f5851d67611f34a3\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"20d4edf5941ce646\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"45162182683b901d\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"57e4ed480b3d079a\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"72f90c6bc86dc2a7\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"0eb27f7fd59adee3\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"ed57a629a047e8b2\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"e184a0ff562a5b93\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"b91d6b108d3150db\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"148ceafb27e970ff\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"e6e5362c56138e1b\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"d7bd4b90c6449b1f\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"20bb25b0aecea8fb\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"766d35be878e84ee\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"bd3c0e77ad71a53d\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"4deec9d7910cfe5c\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"72e3c1d19b4356ba\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"65012bb6e9476baf\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"a636e759b1ae885a\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"66bf241c5bcbdcc3\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"2dcd83b50d925fa5\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"d6178416a9fa40ac\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"b21e8c417ce8b4fe\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"1ac48e20b8e65467\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"6bc88894c76e5a25\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"bbc28bff0bbe47b1\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"392220de88c3627f\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"f1b4c490c683bd6e\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"ac6d7b423b8335ea\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"8972313a905c51da\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"989b326a7f97b255\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"c6d263e6cc82973d\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"1b625b53bc3e9dc6\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"55a4c3c10f2aee0c\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"866f863952c0a13b\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"b778f618a45ceffb\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"4fcb770990b3d148\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"3c30ec7b4b099eed\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"f21d8cd460074ba1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"0870ef507d7ca516\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"754071854ae9df57\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"a3f1b788a20f9d56\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"5737f27204668fbc\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"0943ae5ab2d94e87\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"484cbcd8bd010839\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"8d49d016538973e1\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"4050a00e5ef2a645\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"0eec0af1fab2f0b8\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"9589b4c721dcd85b\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"2372aa8612ea054c\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"95c57d8cd51ad49c\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"51de8ead630b61e3\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"2a4569afccec76cb\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"e1d827963af3fec3\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"a334fd66ebd876e5\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"51f8d5ea6cf6b6e0\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"9332cba64627ffed\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"c1170a119817087a\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"4098964fbddb042f\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"bdff29a4c388ac1b\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"c70b6f3927548154\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"78071fef6e51ddf3\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"1cbbcf2018c54811\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"e2868893b469c541\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"0a4d4cef9fc31dbb\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"2215a24cdfa81df2\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"56ee242a6ddaafef\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"13438212d00abb20\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"94d23e66af144d0a\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"d378c17fbcadb612\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"cdfa36f50e823777\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"5b1151cd5687a738\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"cafb1d0a300613a9\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"48d74d09870d666a\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"c95ff6f57b4895e8\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"87c6410f3ee4c8d2\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"e9d6db246e97fd0e\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"db62fc309680fcfe\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"1aeff8e3c93a3af8\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"6fa86a7ff9c8683e\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"dc708d1acf2d2f20\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"40c632d69b78656c\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"d882077af3104efa\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"33d8be6deadbec4b\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"fc281b9af1e0dc6f\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"fdb585c5783b932b\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"10f27072b81e8911\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"f0bea6f72ce18f49\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"ed8dfce620abd982\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"7ec4c33e8d701b78\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"8042999ae019c502\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"9685c0008d6543b1\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"0d4092e25a593e3f\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"93be9b756d5d77fc\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"01c4b14abaa2b8b9\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"e3138a6fc2c13f2a\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"68ebf0dbde675e7c\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"4610092b4289d2d0\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"f3ad904c0d89b5d8\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"8eeb0a27d43fa89a\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"38688c505d9c58d1\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"714d4cae80f7cddf\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"edacf267f9daa8dd\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"5747077f4133b56f\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"d7e0071592abdad4\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"f9879eaf595bc30c\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"e8f72df1111c9879\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"3681eece6519f558\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"5aefb36cb4f67379\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"a2b05d6871492c3d\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"28bd1721160070ce\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"f342830b4d246e0a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"ff61738965cd65b8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"fa79b6550bb0433f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"9006e318c1ea6fd1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"c88059dbf2aac185\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"77d241d11d27ec90\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"9cb1991afcae6569\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"898f99227f3fe626\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"2aaa69b2928752e4\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"0d847f4425156cb7\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"521501d24d57fdef\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"bdb8c515f013c386\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"419e3288fc47b459\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"dbdf0111e30d0831\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"74f13a137892fd83\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"a034ebc53ea95f62\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"89bda52f4d7b4b86\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"2a6ea99b8545a0b8\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"ddc13117655a9f1b\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"8e2c7ad5f988a8f2\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"71989f203251533f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"8ee0b00f1a5c01b4\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"43e1e204aac72451\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"dccb18c3866dd6ef\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"7fa357a50bd7be9d\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"08e5d84c839b91c1\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"bac4174f2d287911\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"2c27f36bd4c36c1f\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"550d08dd72083c97\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"5358b0833498a61b\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"f02df04607e3f880\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"520211eb0ef5eb7b\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"285e312f91b200b1\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"64bc2594191e7702\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"dd4cb2e78462a6ec\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"72c555952264c3b7\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"0841839cfe815a46\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"a955c0c60deb4b48\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"2270bf5b28c264f6\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"b5b30ae54a1321eb\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"4619797714348385\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"bf8d5243a6b342d4\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"4a204d1714d79596\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"b4aca2720edf0716\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"1f6c241efb78c3cf\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3db96ceac4973778\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"3e616891f23bbb95\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"18bc42668e755e12\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"dd419a2a5bbfa9b3\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"9128457ab2a96454\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"535f8041f8019532\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"1223d086a50b7e99\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"833ef5e39a1dbecb\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b953859c45cb713f\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"ceb55b3899d9a8af\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"31ef3f7193911233\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"ea4d827ffdb92915\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"464ce956e70a8ffd\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"599f492f670803b7\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"c30702cdf2c5eb2a\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"45df49a542975657\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"f0b0a35d09d6ff10\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"aecd873bcefd95b6\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"d5d3d14a3ef51ef5\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"b5d6c5b5aa3e14ee\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"acda0d29c0f168d0\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"acc9e4a42eb0956f\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"a21f41d3115dcc1d\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"ae9fab708ab0948d\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"47c7462ef51370af\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"040bec0f9e31a879\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"835de64feb61d154\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"84c1cffcc42624eb\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"35a14fe8ca73fe1d\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"2c6289765b2116da\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"467d493b56a8717e\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"c27794f5c86c6c08\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"955034561167851a\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"a96a49fee2c1ded4\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"77e29e337f7a9fc4\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"40cb918f52ff360c\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"275ea7596698c883\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"439c266471624c2d\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"26c72fb8765a8e51\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"b0fc439bb3b8c9d8\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"0afa4777077497a9\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"8896281f199c3b3e\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"b8e532b7801c2284\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"59430ad31a889d1b\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"3cb55b6134d51147\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"1c4155b05ffbea5c\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"4c49d9fc54c4be2c\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"cf7c309c19ce44f2\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"7bb1898e6b11456e\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"56113ab214478c19\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"bec8329e1876b4b9\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"7bd463651197ece9\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"e35b309390e56e29\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"7dd91cc39221db2c\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"c396de877d13d933\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"4cd6d51e260b7e51\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"383a8c64b76e60b8\",\"/knowledge-medium/src/plugins/geo/index.js\":\"33459f800e6f3c2e\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"82d9645fed305926\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"c4e3666b2598e200\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"9fd36b303c700426\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"36a17e8ce63436b4\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"c2c389dbb0932f4d\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"f176e7df76254a08\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"5e6961afc9c6b6fe\",\"/knowledge-medium/src/plugins/geo/query.js\":\"ee05a994d3c8ee08\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"a1e6ae2df3549145\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"0a602c5f21c3b276\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"1c4384fb0f10cf6c\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"662cd149684a22dd\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"a3f200ff50814159\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"849ecfb2cff9d4f8\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"74e84d10eef2e9e9\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"c12ca7517ff0b891\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"29bae5685eb43607\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"44a21342e3d8ef04\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"93ee19d3f1026aba\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"47f5ed9b852f10da\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"f117ff578fd3f15e\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"88cb517018b5e5d0\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"d104a9acc80fd482\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"59b4d7904eb2465c\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"312fcb01c85f4541\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"ee997f0c6ee80100\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"cae567905f15114d\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"5fd3d59402783140\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"c9d223c7a07577f4\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"8c46e8ea38186bbd\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"9235335714cfd412\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"6dc8fbd206e171e6\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"0ee9da3684702cd7\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"7b5c5ec15d64c1b0\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"4cac17d9a7c4711d\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"5634cff6cb0bdb1d\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"b24f196f38940d01\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"6aa7317b42198b9d\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"8bd8fa25622c6493\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"94bcf383a7895729\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"197c0ae0778472cb\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"49a0643ebe521b00\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"fa3a9e0310a1c47d\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"405803bc3f47eff6\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"dcd487c2685acfd5\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"bce42c0114fc4254\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"dc8c54f91face0df\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"6684a8c9e332d472\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"3630184876dc78b8\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"6cf9daea05af3ca3\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"11e946091b3029b0\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"dfc1a367ac501963\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"52e6c1cc2419a6c2\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"2dd72d51991ddcfb\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"14def2a8e25e17de\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"129a67e86d075a8c\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"16c88e4ecef8ff76\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"48be000f5a18d6e7\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"5d79d1f56089573c\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"7d8ff1dcb1283484\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"c2a53f499c8e0c35\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"cb550a08c81220b6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"a6c9f7905773c1ad\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"0232df9aca64e6ce\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"6ad7a36e7bd62f77\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"db14a3b2ecb07018\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"873fcac0499aa4e1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"36131f516c9321b4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"7b6aacea3e6ef0f2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"185391c3e5735234\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"07eadef4165fd5e6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"bf87d2d39185fbe4\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"fc0b07d03749e839\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"c2392332a11ba5c0\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"1a6029f62b590f75\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"62b3ccfbfd169a4c\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"845db31ef8933fcf\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"95159548e0e62270\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"7202ab164e7bcc6c\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"67fa44d2b7803123\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"3d3d78ef015cc95b\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"721399fd2b24d87e\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"97edf6949832d93f\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"3be03a24fc717d9a\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"435f1a0ecbd625ad\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"d79cb491a984f5a7\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"fbaf51167eb2ef36\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"8f6972e07c2591e9\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"d9c5f80423cb3c5b\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"db98c816c42a50f6\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"bd08eaa08033b2a1\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"73bab8840b628087\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"7c69b77d1cf00616\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"81f5845314c04a38\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"4c896f48858fce94\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"ef8db6cab72de047\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"812ec5fd739c39a1\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"d76b0f8ce368bf62\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"f81e168eb3590680\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"a4f60a98c50cac4d\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"9fcb32f5b2fe6982\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"06e55b2281aef274\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"a22b3d7381f603a8\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"6c84140a91ff1e71\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"8665d1a3042e1031\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"c321e277094eace7\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"aec3512117a119e1\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"ecf812e8f3319484\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"d73d51f30cac603e\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"663a2642936010d5\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"6d39d1509fca7738\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"b47465e966192ddf\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"f3d9318f65180ede\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"c473497191420e9a\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"1696cce26b7ce0a1\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"e38f0337adfee3d1\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"c5a8bfacff7ac4d4\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"fe21d11fab94b373\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"c58c4f4ca2c46338\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"53eec68397e313d0\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"df6b2b3f801b773b\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"30dac47b03e43865\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"00ee989f6a3ceb43\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"71917d3961774c56\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"24cbd69e46fff762\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"c9adc5881b9816f2\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"4299003835c75e20\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"ca822b98d23777ae\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"258ae4883de53c50\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"aaf4b3e6a60da2e4\",\"/knowledge-medium/src/plugins/recents/index.js\":\"aaf3fd1b95ad479a\",\"/knowledge-medium/src/plugins/recents/target.js\":\"9618bcbd0283a775\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"202d52e71cafc4e5\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"d670a4e9bede2bea\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"241fa7b7bfca78d3\",\"/knowledge-medium/src/plugins/references/index.js\":\"2ab399bf44941a55\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"fea85784c521885d\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"5a96323c4763ac2c\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"b86ae049f2a79943\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"032091b897902f23\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"fe845f09e87c4b95\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"a3793ca29e733fd6\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"688810f5cdd8efb3\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a1af092fbb99926a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"59a61ef691e1369f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"1ba634f0a84b02fd\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e00db0a02b69014c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"892bad7e732f4655\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"fa5d2aefa40f2e7b\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"d9286a362808d585\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"b1b3b5935df38c93\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"128b160f7a231464\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"5cd85eb1980f7a69\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"546d08739aafd4b3\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"576b2c926c501273\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"8982c5ab938d809f\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"ed504a8c057bfd50\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"15c2ca1af867d7af\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"25450263c91871ab\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"d88b24e34ce8cec7\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"3d6cd2a897a4fc8f\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"82dcf380afa06d83\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"5d4a1fae1315b092\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"d72a6e5a3120c9eb\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"6f3d9b48054f6d64\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"eeddc83ce03a176f\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"c24310d890a8a1fa\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"5aa610f7d88c3930\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"f6e9576c865e3697\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"12a0199320cf3f37\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"834410e3a643674f\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"1413e4e69ec65180\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"6a93b3700071ac4c\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"14d87b4bf054e5a3\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"8da5dee26cf931ca\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"7e3129d6d199aacc\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"6ab54de670a2a40f\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"8870443cde109cdd\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"6d6ad47501a85a9f\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"ae42c6d416902e06\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"285651eb10d2aa7c\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"7c573a7c83837019\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"344ca8b2569f30c8\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"dc1c4151b1b1fc88\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"3aa196e364679b4c\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"a343067b8b5e4824\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"34af0ac2312aef40\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"24a928d486d11980\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"cb5d585dba2de18d\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"6829ad0be000a71f\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"7ef41a2d65d81a98\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"11c1a0eb76141b32\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"3c2e327b29b7b82b\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"e0d4a014359d9818\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"60789bd7d5f7f0c4\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"5d701df9b3fe6c37\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"660a55657e16424f\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"38c4b2f1005abd91\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"a4d187cc4d48408f\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"9814cc42d379e08f\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"c853a4cf3e31ddd7\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"ede5d8ec20f1061a\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"0fe9a3ef9da03823\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"52b956100439974f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"e351bc38664e9da9\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b25ea1f28cfd7ab0\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"3276d51f26c21c26\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"8f435aa2f847f449\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"9806ab66a6ef1df2\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"182179b6dd90b817\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"29d8e1cc25953065\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"1bb0787458ffa7f8\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"97d54c83de01cf80\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"74d129e1e500a36a\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"0854ebde32ad2524\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"cbb5723333cf1398\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"7e40277cbd5d4b3a\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"d283db1ae0c9ac76\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"14132a18600e0a60\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"3dcb500ee24d69d8\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"50bd340c562f8704\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"de336f6fad1996f4\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"8075ceed73497fb0\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"aabc6fa05387898e\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"230d4a52fa9a552c\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"988552fda41dec2d\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"a617f6258935b44c\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"f91ed707928aed4f\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"0574ab02c697771a\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"0f779fd4632dcc4f\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"1dffa35e6868b245\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"944353ca73852b34\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"e04bf0b80d3512a9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"af5f68c0974cc7f4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"4aeacbd97c4e4ac7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"0ba1ad3b900c209e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"3132149d316dff3b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"10500331e8a4b5b3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"c5d0f98fd97c94d5\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"17857aa5f57a7416\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"44ed9eca2549cb10\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"214979118fe73c2e\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"862869b9d9c754c5\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"bbc9e14dac3224dd\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"a484be3fd1822de1\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"90545eaef842adc9\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"2010834066d67ea5\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"91b48de10018f13f\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"d362b721e8f143d5\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"ce5c996ce9dd9015\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"b1adf5106f0995b7\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"9ecf4cb2089aae3f\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"76fa099564fb25e1\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"e61d18d30695ef3a\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"e9e6537f1905a6b6\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"e78c0febb3d73b81\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"12ea4316393526c1\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"bff4eb22d64c6df9\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"6633d5d3d15886ea\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"74216c96aa886c93\",\"/knowledge-medium/src/plugins/tables/index.js\":\"045ee524f433c4c5\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"3a4218d63cd06c2e\",\"/knowledge-medium/src/plugins/tables/model.js\":\"46207ece09aef604\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"a01293bf86e57d17\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"2ad704393751b2ee\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"3f658713d4b8cbe8\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"31959db4dbe12408\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"67b07dbab815ee29\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"d1afa6ea9eb327f3\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"87ed329d654c65cb\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"3c3f55e2f795332d\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"1a5993a216d9ed39\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"6b1edc97c918e054\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"a9adf504a5e39c65\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"af32d36fd04b4030\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"af678aed20a3b86e\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"78425e702dc19d50\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"f7bfdefa3d9c6e45\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"8295d444cc16bb57\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"5d5b718c51886edf\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"ecaa1ed59e3bfa7d\",\"/knowledge-medium/src/plugins/todo/index.js\":\"97f426e74eb988de\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"65d649f7bfb21884\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"70ac8546a1298a69\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"7c0b952e592e69b3\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"9f1c89a4b1572154\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"34b206ab8a8b81c5\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"a2f17191abc9c7ff\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"91daa373db3c60ca\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"04175793d91453f4\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"c6011a6081f54dd3\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"db616d3c5c6590b2\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"397fc87ab8432cd9\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"63c35f6b723f6da9\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"79e8d5ea9bb6c912\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"359698060777cedd\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"e415cb6f436b080d\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"b320124db0cf50b0\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"c44a652669e51a00\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"6db530b2f5d30cf2\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"337ce0c1d38591bf\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"a63860af3b8ee1cd\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"9c77154c84f9c6c2\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"02f2e556b483629b\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"2de4de5c8eac31ff\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"1cb40cd292bda0e8\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"f67f15d93fcb499b\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"47a5163b2d30c850\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"ebc3a4b83bdc95b7\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"7a28164a0a3f9186\",\"/knowledge-medium/src/registerServiceWorker.js\":\"ef40bf82779dd26d\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"c46e56aa2273757a\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"100a4d9c274beff7\",\"/knowledge-medium/src/services/authStorage.js\":\"acded224189fc532\",\"/knowledge-medium/src/services/powersync.js\":\"cfaec34a40d2ee69\",\"/knowledge-medium/src/services/supabase.js\":\"5d88bae2321f0d1f\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"b6a2f7598201274b\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"2aec7646208481f0\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"5c6637a8d3145464\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"db547fe660f5a98a\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"8eb46c85d3971533\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"1f23625251fcee01\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"65d82aa3826f8f28\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"39a544e266c6ad61\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"18da3fe71acec899\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"c8258f0fbc135457\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"d63956a596320b6b\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"4aefaefb3bb5fb5c\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"46c09acc8c709469\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"2076334c81029eb9\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"60073699d8efdea1\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"1a7ba6d356d8ae13\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"cc088bb2e004c48a\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"1242a8b2308b3509\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"a01d66998b6b9c44\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"10f6fe8b8170ea7a\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"aa69701757b91a76\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"c9c9baa17884e7c4\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"8396d8738a7416ef\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"f871c7a19665f450\",\"/knowledge-medium/src/shortcuts/types.js\":\"2a7745d16f36c644\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"a018764a8110df12\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"265c545153da57e4\",\"/knowledge-medium/src/shortcuts/utils.js\":\"f209840d2b386c1b\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"508766cf0e3867e5\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"6b3569936d1d92d4\",\"/knowledge-medium/src/sync/byteTransform.js\":\"1ddc189b9bf03587\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"0117476a63a6833b\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"ba94ee535eed6c81\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"1146eb7df92b00cc\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"415a0821d09cdb1d\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"6d888d41dee3f734\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"267331a0c9bade42\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"cfba7efe70a959d6\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"e44fd2bfb45414f4\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"61424f5324e9825d\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"8dcb119342925740\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"ff1729ed6c82a094\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"72392dc54a7e6b8a\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"ce7350b8257ae4b8\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"8e8eabef9ff930f4\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"18ddf8765163f17f\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"c68d6b3400573856\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"0d8df468d702b10c\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"e80253d82dcc1b85\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"b4415e871d78653d\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"d3eade1da021a475\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"caedd204f57a16f3\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"0219401869a55eb3\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"85a2176dd818867a\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"df0c5bf60ee37475\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"dac59b055a8f9819\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"d709a1563f78787d\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"fbda51f851ec8df9\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"60860b9a349d8245\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"f223a3b101e0b7a8\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"1e392b32afbafb59\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"190198075d2945a9\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"37239e8004a7f218\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"5008089814e04b44\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"60f056b7508114a9\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"3789549b0a36ea49\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"b9fad372e9b5f7af\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"609513ff99c82186\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"9e5d2e6a5764384a\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"c5d6d61143c8177a\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b5a54bd15acbd785\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"ecd0f63291b42aae\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"f2079752941223fc\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"09038bb754e19ca2\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"15775e0b90381d04\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"5fdbd1e5fafd532a\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"34791636f8fa0159\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"a806d997b0ecf584\",\"/knowledge-medium/src/sync/transform.js\":\"5bf61440457703dc\",\"/knowledge-medium/src/themeBootDefaults.js\":\"469ce926eaca574c\",\"/knowledge-medium/src/types.js\":\"721f03ae2c9f139f\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"a5601fa6dde18403\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"77b4755596e19afb\",\"/knowledge-medium/src/utils/array.js\":\"11ed8658f18152e4\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"ad6f57e051c7c622\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"c30a959b8bc8f8e9\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"3e0db4680ab4e979\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"a7d0bdeb3a94efe4\",\"/knowledge-medium/src/utils/callbackSet.js\":\"226384764cd1abe1\",\"/knowledge-medium/src/utils/clientId.js\":\"da64829343924922\",\"/knowledge-medium/src/utils/codemirror.js\":\"54a83cb3f12a9d79\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"a277e56f58826852\",\"/knowledge-medium/src/utils/copy.js\":\"5508c208b08495cd\",\"/knowledge-medium/src/utils/dailyPage.js\":\"5d91748624682eb5\",\"/knowledge-medium/src/utils/dbForensics.js\":\"a7c69fc5432673e7\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"5dc984e10c7fe9f5\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"39137b870ac99e0d\",\"/knowledge-medium/src/utils/dialogs.js\":\"2a4d0ded3b7b30a8\",\"/knowledge-medium/src/utils/dom.js\":\"b4c40929a9ec597e\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"f2757086b0c57ee3\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"44245b0ddcba759f\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"9c017e6212019f5a\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"59f4abfbe61f2be3\",\"/knowledge-medium/src/utils/flipSlide.js\":\"262523d11dc2361e\",\"/knowledge-medium/src/utils/fnv1a.js\":\"76b43fa63bf56051\",\"/knowledge-medium/src/utils/formatBytes.js\":\"6d8dd3377b37662c\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"e79d824621f54d1c\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"b03936f46679baf1\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"6f52f34ff2c08b49\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"4ed4e4ba058d2bdb\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"698ce52d887aad77\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"450d3db45a5bb74f\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"c5e568a21913a1a6\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"5b3e4ff8431b27c6\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"b4e12b3c56b1d559\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"e0342118017bc922\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"7b6ade181b3dd3aa\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"ed1d89b3ce66e03e\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"1e426826e80871d9\",\"/knowledge-medium/src/utils/markdownParser.js\":\"e609c9a33fffd994\",\"/knowledge-medium/src/utils/memoize.js\":\"7a7b2e1eb74b81e9\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"cf5c6a6dc1dfeec2\",\"/knowledge-medium/src/utils/nameList.js\":\"b99c3b06dd41db76\",\"/knowledge-medium/src/utils/navigation.js\":\"19474f4d50b41fc2\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"6e3c46bb0ac09b52\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"74e2ea225034087b\",\"/knowledge-medium/src/utils/panelClearance.js\":\"5af32162a9489f27\",\"/knowledge-medium/src/utils/panelHistory.js\":\"bb6f8e22f26f02a0\",\"/knowledge-medium/src/utils/panelLanes.js\":\"ef6b26fce7cb8f82\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"feb60f7fd7892fc0\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"94ce03914d09230b\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"7ff67c563407f722\",\"/knowledge-medium/src/utils/platform.js\":\"9649539ff718be27\",\"/knowledge-medium/src/utils/pluralize.js\":\"5e670ef353bd5c9e\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"bd49209693f5fc4e\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"a42788d062cd5c7b\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"7c2fbdee274d9541\",\"/knowledge-medium/src/utils/react.js\":\"db8a53f5c2a23caa\",\"/knowledge-medium/src/utils/relativeDate.js\":\"6e463eaea335608f\",\"/knowledge-medium/src/utils/relativeTime.js\":\"bdb98d76e56783c9\",\"/knowledge-medium/src/utils/renderScope.js\":\"2bd659647943996c\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"2c59f59e73b8cceb\",\"/knowledge-medium/src/utils/routing.js\":\"3f6b23bde15edf9b\",\"/knowledge-medium/src/utils/safeMode.js\":\"87b7a4f2c9127823\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"a5e346dde8a0271e\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"f5727063e05dfd29\",\"/knowledge-medium/src/utils/selection.js\":\"f7e26c1ef9d5501d\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"92a1355504bb4df6\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"6ccbe3f8fe83e832\",\"/knowledge-medium/src/utils/state.js\":\"237d4b79c56f115d\",\"/knowledge-medium/src/utils/string.js\":\"e59aac7c7021ab35\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"dddf0a34433ca40a\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"30a9322600885efc\",\"/knowledge-medium/src/utils/toast.js\":\"fef2e65671e2f787\",\"/knowledge-medium/src/utils/toggleStore.js\":\"cc41ae759b9eb7ab\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"f945ae959a8fb369\",\"/knowledge-medium/src/utils/userActivity.js\":\"7b5b24ffb27eafe4\",\"/knowledge-medium/src/utils/viewTransition.js\":\"7649f11588b67fd7\",\"/knowledge-medium/src/utils/viewport.js\":\"0018b44e465ddf7c\",\"/knowledge-medium/src/utils/webLock.js\":\"1087f0b4036578d1\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"5660a746e9d4d493\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"f3751c5765f39050\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"d2ac1d976aa5215a\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"3285a49663de719a\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"5e7d83030958c230\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"b42d8acb0ddb84d1\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"b5f928be47e26dea\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"df9a6c30ea95ed0b\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"7a80b782914de1e7\",\"/knowledge-medium/src/vendor/react-dom.js\":\"a19406e90189da09\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"d45195aa79a8d99a\",\"/knowledge-medium/src/vendor/react.js\":\"41b092efa468ec84\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

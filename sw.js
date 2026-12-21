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
		buildId: "523ab05b3a7e-50e84885",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"97c5f717980f8755\",\"/knowledge-medium/index.html\":\"97c5f717980f8755\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DkKC_bJW.js\":\"d1f1e4f9d61a8ad2\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"cd62247059ddbad3\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-ZdEc7CAO.js\":\"bfd2cf9831ddb3db\",\"/knowledge-medium/chunks/FacadeVFS-BdBgiqqA.js\":\"f176d51cc1acc8e9\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-C1wCggnt.js\":\"3ba4229ed566b346\",\"/knowledge-medium/chunks/MemoryVFS-CruubcJQ.js\":\"72d916d5a0b3454c\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DlTygJiI.js\":\"9a8a2381e671fb51\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-8xTQDt9Y.js\":\"8cd18a9ca5b8538b\",\"/knowledge-medium/chunks/Preview-Btg9wM_0.js\":\"c9065cba4cdbb0c8\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-B_L6LpM0.js\":\"ee1360a8f903d268\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BGqIZjeQ.js\":\"3d6743d7dc6da645\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BV_zS6r1.js\":\"57ab1132d2136db6\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports--EJlgsv5.js\":\"b781d7025934586d\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-B7D62sXe.js\":\"e0d8b9b1ef2a4570\",\"/knowledge-medium/chunks/react-BGKio7CY.js\":\"e1055474eaee9931\",\"/knowledge-medium/chunks/react-BSVmtsAW.js\":\"a3a3aee6e7c79a31\",\"/knowledge-medium/chunks/react-BgAr5jkA.js\":\"3769812dc777658c\",\"/knowledge-medium/chunks/react-CUrnPBPY.js\":\"27b9e53319209933\",\"/knowledge-medium/chunks/react-D37-83Nx.js\":\"07491e0475320cf9\",\"/knowledge-medium/chunks/react-D9sS78g_.js\":\"983eac393450bd2c\",\"/knowledge-medium/chunks/react-aK2zc5FC.js\":\"8d68158b24eca624\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CATKZg79.js\":\"754345412eea6b0b\",\"/knowledge-medium/chunks/react-dom-server.browser.production-1osixlFr.js\":\"22deb1d4506b5837\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BkG-TQI7.js\":\"1740022f4538d3da\",\"/knowledge-medium/chunks/server.browser-BQjKmIZb.js\":\"aec31a87358aefd0\",\"/knowledge-medium/chunks/textarea-94QDcwof.js\":\"8faabe9e5cabeba3\",\"/knowledge-medium/chunks/ui-B9DjMwaf.js\":\"05bcf790ae3f141c\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"9ad7c167a4e0f04c\",\"/knowledge-medium/src/appUpdate.js\":\"dfecc70af378d862\",\"/knowledge-medium/src/appVersion.js\":\"7c4818f6761231bf\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"cecc3cc7e600118a\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"c804f8b078ed6b82\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"15c5dc21a6beea8c\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"276e358d823c905f\",\"/knowledge-medium/src/components/BlockComponent.js\":\"47b80af42fe131a7\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"1406a4512f879e40\",\"/knowledge-medium/src/components/BlockEditor.js\":\"0063c209c80a01dc\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"b9a5bf0c3abcbf1b\",\"/knowledge-medium/src/components/BlockProperties.js\":\"7a349128aa514319\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"95c9ce041562fac5\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"19b2211afcca9c3a\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"f7676fd9cf241b0d\",\"/knowledge-medium/src/components/DividerHandle.js\":\"a6044d448013f0b4\",\"/knowledge-medium/src/components/DraftEditor.js\":\"d3656aa1848ea7e1\",\"/knowledge-medium/src/components/GutterPill.js\":\"07696d3d81241513\",\"/knowledge-medium/src/components/Header.js\":\"db9c74ae42da51c0\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"83545568681eb09f\",\"/knowledge-medium/src/components/Login.js\":\"85087728acf77cb5\",\"/knowledge-medium/src/components/SourceReview.js\":\"d4ed7fc05e44a5dc\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"7ed5fa8b86e252cc\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"274168fda383d10b\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"615d8150c8514acd\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"8087d317c369eb66\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"83fcaf9bf7d40fe7\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"f5764a2b72768eca\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"ae82161e7c2ed610\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"6ae9f314a92eb8c3\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"5d83cac478bc529a\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"4f3b0d70e994bc69\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"6f3632917542c999\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"0634b43d8b064beb\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"0d5b7be52ed88b02\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"98628d05b44ec333\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"6b37b5eb32c76036\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"1a7cce196dfa5618\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"0448248ec9873c02\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"50e3e5920c61592a\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"74e083c1ba4d66a0\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"001d06004a230b08\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"e9acc47975b0e53e\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"2d5dac78557ebe1c\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"10b26b783dfa969c\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"845e16c23ec3aa33\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"ea9f28c4e57d769c\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"4fd3c5048f43c78c\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"49e060aa6f6e345c\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"37cc4014c1ecf1e7\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"cd7f6cbba02b25bd\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"212d4bc5f9e69e65\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"b9ea661c04de1570\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"7643ef107a6c1811\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"a293957e0b852c4b\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"5572258f11406c60\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"c5ed259d8f7c4987\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"c7b276e17e098fc3\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"3532ce8dcddc22e1\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"3a1488aceb1c2ddb\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"0fb244654d5094cd\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"a7f7ab69768447d1\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"888aa0c78979138c\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"c0f630d2bb0fc56c\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"3efc4281fd49b0fd\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"7852c87efe476ab7\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"cc3727cce9cbf7c4\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"0288c8fc61af269c\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"19ffd0f486574c4f\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"45124503e0a7d4c5\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"fb07b0a0b018ecc5\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"f86178eea45fc571\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ea5fbaa35c8c865c\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"a112b326c70d4b2c\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"1060809221e53df5\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"ad57e4a70b08f749\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"a98a22e74db8cf4a\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"07493283a0b951ee\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"53d6330d6025de67\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"669f4b671c511883\",\"/knowledge-medium/src/components/ui/button.js\":\"bcf5558dac9672bf\",\"/knowledge-medium/src/components/ui/card.js\":\"84a71c67c3c77451\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"4c38231b9ddd7aee\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"f060f70ab65a2cbe\",\"/knowledge-medium/src/components/ui/command.js\":\"15eaf33dedfe8421\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"cfd0f5d983732f6b\",\"/knowledge-medium/src/components/ui/dialog.js\":\"1444576eb36c044a\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"5f5bc3074a346fea\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"146b6fdc1d481b18\",\"/knowledge-medium/src/components/ui/index.js\":\"4ab2bf04b46ef9b0\",\"/knowledge-medium/src/components/ui/input.js\":\"5985a6faee25c28a\",\"/knowledge-medium/src/components/ui/kbd.js\":\"039470ada4cf21b4\",\"/knowledge-medium/src/components/ui/label.js\":\"1fa59d7dac98fe31\",\"/knowledge-medium/src/components/ui/textarea.js\":\"0c947122cc28debc\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"e203669d6d464013\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"3ceaff86d6adb61e\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"e44a9dd9b7e223a4\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"cd857e1981151664\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"fc6aa53ad4ea4105\",\"/knowledge-medium/src/components/util/error.js\":\"ed244bd8007e88f2\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"1b8b6b2c41b14f6b\",\"/knowledge-medium/src/components/util/suspense.js\":\"655e5bfe83486fdf\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"570c9260d17cac99\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"dcd0df997369dfbf\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"4e6863e657cbd2ce\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"70c0a9d698a1af76\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"591f9042676ff521\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"6645f1081d7291fa\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"56dd951833e1950e\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"d962e86f36ca4398\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"0af7a51b536ef167\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"0402523de4a65b13\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"18e49c7f5899c58d\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"97352449d277f956\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"b88fc14b4843ced0\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"d9bef5bca26e71df\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"8ad5fa21abb7a306\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"7075c6500c105c02\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"20896af8298e3ea8\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"279bd5b2b19b8cc7\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"2aa42f2fde2a1e11\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"a7fdda1c332fc314\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"aa569d9c154f4a7f\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"4b389d0d59f8a862\",\"/knowledge-medium/src/context/block.js\":\"6afd3d7bb5c5fa5a\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"119ee8fb2a85c620\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"3fce2472b7bc5f6e\",\"/knowledge-medium/src/context/repo.js\":\"a0c5a94069fd3438\",\"/knowledge-medium/src/data/aliasClaim.js\":\"14a34a459de5751c\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"502f9b9d3a05fad2\",\"/knowledge-medium/src/data/api/blockData.js\":\"dd21dec6fdf5cd22\",\"/knowledge-medium/src/data/api/blockType.js\":\"c45b1fe6cfb15ef0\",\"/knowledge-medium/src/data/api/changeScope.js\":\"89b3494951c8e124\",\"/knowledge-medium/src/data/api/codecs.js\":\"b19a9f0b78d0aaca\",\"/knowledge-medium/src/data/api/derivedData.js\":\"b09bc3d356263cb4\",\"/knowledge-medium/src/data/api/errors.js\":\"9b5d594d8a156e9c\",\"/knowledge-medium/src/data/api/events.js\":\"69e3a467101c33ac\",\"/knowledge-medium/src/data/api/handle.js\":\"9709f429b0adfbcd\",\"/knowledge-medium/src/data/api/index.js\":\"9ff83c6c755e0fa1\",\"/knowledge-medium/src/data/api/mutator.js\":\"366fe1b98c954890\",\"/knowledge-medium/src/data/api/processor.js\":\"2e5284b03568c3ef\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"c792d288e11ca796\",\"/knowledge-medium/src/data/api/query.js\":\"02b9a74e25b1c39c\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"04137dc4358cfc84\",\"/knowledge-medium/src/data/api/schema.js\":\"9709f429b0adfbcd\",\"/knowledge-medium/src/data/api/tx.js\":\"9709f429b0adfbcd\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"a322bd9ebcb311dd\",\"/knowledge-medium/src/data/api/user.js\":\"2956c8828c83ca23\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"8085b652467b95c2\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"2c9b099020e2d246\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"289569d0afc3f8f9\",\"/knowledge-medium/src/data/block.js\":\"de41b90468b66fda\",\"/knowledge-medium/src/data/blockCache.js\":\"aec6bd0001f07581\",\"/knowledge-medium/src/data/blockId.js\":\"2c52248d65862a1e\",\"/knowledge-medium/src/data/blockLiveness.js\":\"57795ee4dfca5801\",\"/knowledge-medium/src/data/blockMerge.js\":\"b5f25f4e3032a487\",\"/knowledge-medium/src/data/blockSchema.js\":\"1716c94f5ee7cc8f\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"5ce40992a3eb0e3f\",\"/knowledge-medium/src/data/blockTypes.js\":\"333783fc4e13263d\",\"/knowledge-medium/src/data/childrenView.js\":\"8a79a380940786f9\",\"/knowledge-medium/src/data/clientContext.js\":\"7921996dc86a32c8\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"e62fb332f6674629\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"9312501466590625\",\"/knowledge-medium/src/data/derivedIds.js\":\"b06bec76a967d8e4\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"c5ea4115fa661fe9\",\"/knowledge-medium/src/data/facetBridge.js\":\"7cf25b1c1b416d13\",\"/knowledge-medium/src/data/facets.js\":\"945ff70701740ee6\",\"/knowledge-medium/src/data/globalState.js\":\"55777fa37393df7d\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"8c39841a622323c6\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"0cd7355b4169f425\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"790fa52924c87a8a\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"1c558cd3a0f915b1\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"bae400f2b97df325\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"b1d733424727326c\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"48b30c43ac3af6c5\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"cef77a29f7784310\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"3d5d50cbe7be5506\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"b54f7054d6c392ec\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"714dbee62fb4ecfc\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"d5198f54dc0936eb\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"168132e51e89ffde\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"5d0529940d8d6a72\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"2e74857cef07884d\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"aef5f4a8dad062bd\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"32197b3ad20f385d\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"0aa4355e57c7e0c7\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"c5439ec6c00a4f8c\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"9999cc0560dc6f41\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"0766234604cf2c38\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"a296b964c83989b9\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"0b6b689fc0401d90\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"462d01fe3e1f6e85\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"1304523ca51d27d0\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"2247078a1454490d\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"4e746a973cbe0863\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"e54098614ca6b2c2\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"7afe878ce6071ae2\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"9d14ed908c22411b\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"d528f05a0d679e6f\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"1116b1863c92dc10\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"90f2fd34654a22e8\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"28c218f0f69ec8e9\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"fe848e4cd4fd8325\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"a64838587f9cd997\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"42539b909fc89e81\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"34ea972d687d0a06\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"6bd0de73f2c1a243\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"8762e86c829f86ba\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"b92d2575445b204e\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"3e254beef4975acf\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"68ef5189571edb2d\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"efcc807a02e6a5ab\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"cb719e180f860832\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"76fe2354a19cdeb4\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"ad07ad24a8699042\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"7c8300bdd070a3c3\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"dd7fd9b0f7253a64\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"0583d06b2faf4a4a\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"ef1409374ee87d81\",\"/knowledge-medium/src/data/invalidation.js\":\"7092d84aa796257e\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"0f3379ddacdfa2c2\",\"/knowledge-medium/src/data/kernelPage.js\":\"4b16e4025bb8a915\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"f9f31ec3958eea79\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"9e05251b2de127c6\",\"/knowledge-medium/src/data/localDbStorage.js\":\"50d268b333fd265e\",\"/knowledge-medium/src/data/localDbVfs.js\":\"2cd19d16dc28d8f3\",\"/knowledge-medium/src/data/localSchema.js\":\"f683d72d6268ca76\",\"/knowledge-medium/src/data/maintenance.js\":\"ce8ab8491830e48d\",\"/knowledge-medium/src/data/mergeProperties.js\":\"655ff81b13ff4de3\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"76e6ce1d9fd17792\",\"/knowledge-medium/src/data/migrationsPage.js\":\"bac078602e76f08e\",\"/knowledge-medium/src/data/mutators.js\":\"30c4b96ef50cc6c3\",\"/knowledge-medium/src/data/orderKey.js\":\"04db66af5f2df487\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"6c9b6766cb0678e5\",\"/knowledge-medium/src/data/outlineSurface.js\":\"d621f7b2c6363859\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"3512dd4c76a019e7\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"2c80e27d68593913\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"f75efee780d1b323\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"879d5ad0ae6c13a4\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"a6496f93bbc10963\",\"/knowledge-medium/src/data/properties.js\":\"9ce4d796bf3ad550\",\"/knowledge-medium/src/data/propertiesPage.js\":\"1a3c6109f3d604f1\",\"/knowledge-medium/src/data/propertyChildren.js\":\"b940fe3481ef32ad\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"ea00c2be0bc725f6\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"82ac336e63c94d48\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"9470c19b9693287e\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"72f980df4dffa3f7\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"f3209d58ff71d25f\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"261491106a79883c\",\"/knowledge-medium/src/data/propertySeeds.js\":\"9899dcbf8d0a6b05\",\"/knowledge-medium/src/data/recentsPage.js\":\"07b471ada92659bc\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"48ccca87b044aa56\",\"/knowledge-medium/src/data/referenceBlock.js\":\"b814b77c08aaa2b3\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"4d90ce60d95b91f2\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"5276a624c7945938\",\"/knowledge-medium/src/data/repo.js\":\"963a0cdb5f1b8f5a\",\"/knowledge-medium/src/data/repoProvider.js\":\"e0463656daf9ac39\",\"/knowledge-medium/src/data/rowProperty.js\":\"9b849ce76bd8fc0f\",\"/knowledge-medium/src/data/searchFilter.js\":\"dc56f767c60287c4\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"75d81eea18c1017a\",\"/knowledge-medium/src/data/stateBlocks.js\":\"00690250d88f36af\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"5dc1a02f6b21b86b\",\"/knowledge-medium/src/data/structuralInsert.js\":\"3187c1d004764c3a\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"eb5732aba634ad44\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"7fd888c68d7203d1\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"010e93472b8f89c8\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"0be677adff81ee5f\",\"/knowledge-medium/src/data/targets.js\":\"4349802506c7f2f2\",\"/knowledge-medium/src/data/typeColors.js\":\"2f63642a9deb22ff\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"0aa9119f5c7d4bac\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"cf4030e2b93d5bf7\",\"/knowledge-medium/src/data/typeExtraction.js\":\"955e9ad99eaf7202\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"359bfc73806a51fd\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"ea3213df57af83f1\",\"/knowledge-medium/src/data/typeSeeds.js\":\"9b163585dce7faaf\",\"/knowledge-medium/src/data/typeTagger.js\":\"9103d5da30cdc6f8\",\"/knowledge-medium/src/data/typedRecords.js\":\"2635ddad0aea73f3\",\"/knowledge-medium/src/data/typesPage.js\":\"13f72ab103c2d853\",\"/knowledge-medium/src/data/userPrefs.js\":\"b424dff596fe6cd3\",\"/knowledge-medium/src/data/userSchemasService.js\":\"bb015888e319206c\",\"/knowledge-medium/src/data/userTypesService.js\":\"3a54ae4e57b81281\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"908b924e8e2ce20b\",\"/knowledge-medium/src/data/visibleChildren.js\":\"e4edf8ba394dc3ba\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"d4cff98665d7cd68\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"8b78dbb07449224d\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"9eed374e8928d23c\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"7d6b8181c3f38bd6\",\"/knowledge-medium/src/data/workspaces.js\":\"c03224fa2568f7fd\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"c52aab6951ddf89b\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"c10a4ac022b9ad3e\",\"/knowledge-medium/src/editor/atTrigger.js\":\"8e1705335f778d6a\",\"/knowledge-medium/src/editor/autocomplete.js\":\"336a77f133c79307\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"20a9ccc5eb677579\",\"/knowledge-medium/src/editor/contentFlush.js\":\"a2613e7f29652e73\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"9df8904ae08b968e\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"5046c980bdcc9191\",\"/knowledge-medium/src/editor/insertImage.js\":\"4fcaf7e7dd3fe8e7\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"a87666f781889c41\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"9b823396cf78ad53\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"13aeda05bc8d34eb\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"9578caff455f94a6\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"ff448b95e5c79009\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"4e5a27b3c54f6aaa\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"668a28b28b798457\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"fa0c416b6465468d\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"238eecd35b5c10b9\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"f880263d70b5a8d7\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"d0a2c0589205d54a\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"4371f4be56761fc8\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"08b25e62f9df6588\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"dac60931daa8cf0e\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"6c6b66795b1c3d24\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"2f4731e8ebce6bd0\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"33f19880c986edfb\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"e65809e8a0517898\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"e1049de5de55e87d\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"8fb2bd3fb67ef245\",\"/knowledge-medium/src/extensions/core.js\":\"bb5a022b4f15e55b\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"1c70e4ea782fcadf\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"7852e88a8ad914ab\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"a524695627a9124d\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"5289fc46a94926ee\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"8020d332393d898e\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"79422cebc52b1827\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"799fdf0bb79667aa\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"62ae5bf1b94ae41e\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"28ad331c1129c264\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"39be93fbfeb80a2e\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"7f0e97b133ba33ef\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"e7da0c390dacff8b\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"6df552363312b212\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"b03e6f0e68334d27\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"be36f70effa99699\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"09c63684ed898015\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"83477dcc59c0ebfc\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"c0745452d20d4355\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"0a966523937786da\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"fbdd96dc5b82c32f\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"a35b871eefa3e27a\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"2cfc5cd486c86c88\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"2f4c25d8d71aee2b\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"0d3dc74bc3dbb857\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"d76624f3bfc92a6b\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"9fa91906ebe9d4cb\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"8976424d01cda3a5\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"c37331037c825b63\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"8ed60bae28810c49\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"e0f4e71ca915b6cc\",\"/knowledge-medium/src/facets/facet.js\":\"f00fd116c01bbbf7\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"57ccf064080de464\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"d05da323813c0afc\",\"/knowledge-medium/src/facets/togglable.js\":\"1c2950f8b9e50e5b\",\"/knowledge-medium/src/facets/variantFacet.js\":\"899f073408126521\",\"/knowledge-medium/src/facets/verbFacet.js\":\"da6b5f9282d65156\",\"/knowledge-medium/src/hooks/block.js\":\"97c96c8f97b2bf98\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"55a7000a8bf7425b\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"74d149854f0da1d0\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"01a44955f495fbcf\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"ced6b16b800f4428\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"a55280757a03cce4\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"acd52a68bdd4c716\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"424b75059dbf506b\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"c2f21c34b789a5f8\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"b087f2c69d371034\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"451d6af83cde2c44\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"f5f57022c4ddc12c\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"4210348049a860f2\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"81105f7d32df0742\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"86f96a86c3346e0d\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"a0c10e30662d2fea\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"b51eb9547d65c185\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"f7826abe858c585b\",\"/knowledge-medium/src/lib/utils.js\":\"434854612640720c\",\"/knowledge-medium/src/main.js\":\"8f9f9bbc81f35a0e\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"bcab3c555587949a\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"da876f3f8f48cc46\",\"/knowledge-medium/src/markdown/context.js\":\"56a4f5371e346538\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"5777ab19fc747e6f\",\"/knowledge-medium/src/markdown/extensions.js\":\"6728e929b3ce5d8d\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"bf79ea27b048035c\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"2acb3daec230d66a\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"39743fbb37cef782\",\"/knowledge-medium/src/minimal-editor.js\":\"31aac86104731c54\",\"/knowledge-medium/src/paste/armedCut.js\":\"4eac5c9d3fb105b6\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"68ca06d1d7fb0f27\",\"/knowledge-medium/src/paste/clipboard.js\":\"a4be191ba3188d18\",\"/knowledge-medium/src/paste/decision.js\":\"1622c6287d7c4ff0\",\"/knowledge-medium/src/paste/operations.js\":\"c2deee2ac4e330cd\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"7071b28dd2488704\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"fb1aac2962776a96\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"2b48d6c3768a67ca\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"fdf5a190bd80ec8a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"4600ff5c83cf903a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"4570fce32a1a1d93\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"7ee337ea4ae40d21\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9d845ff4c0f24473\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"e61977cfa61a2061\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"f9877bab90c62f21\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"7b0a1bc75a38b80b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"59b74e0b04ab42d1\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"88cb5d39bd164214\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"bf5ec60faea8e5d5\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"669d66959c5843c6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"ad4b8e6810c3ba37\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"5bc190aa27f6a46b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"24144ae9349baa21\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"5d6a1ebb63760f55\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"2fbc41dff97e19e1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"f9ef6ee0d76d72e6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"0941661e0a2fbda1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"afc2d7e9923e4d7f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"e07afc017c614d2c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"87593cd43c2ddc2a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"017effec8f89205d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"0592fe9cc44e5841\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"b1a6f08fe2a4d9d3\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"a46309a9ce41d7bf\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"1efdd44bb74bbde1\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"567517ef066cc541\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"4a608736e77f1691\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"167e7c436c4990ca\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"c9b14e62bede1f29\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"0f89e34abe2b570c\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"5fee0b9f57c3e46f\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"9b46c1eec8e9324c\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"d94349818bb41aee\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c66ef365b2bb5a1d\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"47c6bf4ed8ec721a\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"fe0539e896c4b070\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"f7759c63de201264\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"5ab46bba88734e70\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"2864b83a37179da2\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"f966e69d6a2108dd\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"9039ad171cb30d41\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"f3f471bd4a51464d\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"2e43d8837da0539b\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"59946ea084903eb8\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"99a714b8d78e6a00\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"1ebd4d2838e8a83a\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"e1954cbd94162379\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"cf7c16a4bf402c27\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"db80f401b4ec0c54\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"f8131c6247bb4a03\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"9e3389eb9065d047\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"894f8b5dd16e9fd9\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"e4e855af7255ce80\",\"/knowledge-medium/src/plugins/alias/index.js\":\"cc11df7323fed6d2\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"14e7efeffcc6c0a6\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"150d0ef0d92f9cc3\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"7c3beccdac63e82c\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"e4634218b153fcc1\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"961bc4e02ce7734a\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"772782f9fee14ffc\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"a23ca2e0d44fc40b\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"a1dc6a6dc5acfb9b\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"e0bda28d9f844d07\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"587800fb2065a3e1\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"6f6ffb0246ef63d8\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"3c7b3cadd4912284\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"94eef2edac3863b0\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"411def2acada6192\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"0a4919f07043b3bb\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"8d04d33dae980b2d\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"30739cb162d35740\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"334a9155c0430d66\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"be01d13ff789b69a\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"c0e8333c2d949b2a\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"edb646260266b4c5\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"f16a9a4e1ed4f4dd\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"4510e64d9b4dfba2\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"aed2374bce8ae8b7\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"fff72b9d91f3a33e\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"ed5b0a58abe48339\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"6f0ca90bc9393cab\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"3c0378bdf03f6343\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"d3d508cd2ac496c0\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"686ea2a782055b9e\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"75b2435d7f1b2634\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"c7893d8021f003e9\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"c51792ab15e9ca1e\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"d68953cd3ef3fad6\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"6a895ccee3fac647\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"dca3d4856969edf5\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"1437795aae89a223\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"a6720776920c5bba\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"5b6459d73c331fde\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"e98fa9a37554d144\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"340333b386cff901\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"b717383acb9f69c9\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"0b70f89d0368415c\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"57b86800a45be433\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"8ed391d5f3775bfb\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"c638cdb11a6efc8a\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"9f06f0372488df60\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"c8843e40a2077cd9\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"7a7f5f8067aeee97\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"487824f912d33dda\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"f376a7b068f40cab\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"0ce267148fd2d11a\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"06655a5fd6a6cd3f\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"71101cc4eeac9690\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"664c2784762c02b0\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"0c06814ba70ab671\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"1fd230ce2928ce29\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"53439d6cdd43e1d2\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"8c803f06f5d6ca6d\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"731803a5fa0e333f\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"4bc585bf92ecce63\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"578935527f3f5083\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"d5168a759fbbaabc\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"0427372614555fe0\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"3299ce9e984724ef\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"c5026c648e328f41\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"675c2a489c384c78\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"a6b449a42c1ed327\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"acc66b417d9e21a6\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"5d931f6e8828d509\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"e67520278106a906\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"7a79aee583368042\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"99d364c69f9bc425\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"5d507a23562904f1\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"3a38d306101af596\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"cd58ab0da813f0a5\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"1518db152787977b\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"0bc4817be4a71a2d\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"0079a5143a81d3ff\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"21232f80ed1e9e95\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"f396bc923cf06258\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"34abf16fe5cf6d50\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"3d051a610818b18c\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"fac920f63af94a97\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"a3e47983cf88a4ed\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"7f57a5750cdc2c27\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"56a3ff82d4c0503b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"df7889af92dccb5b\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"68c60e04bb18a461\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"301f58f4ff6eff9d\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"e8f8a9639eaca960\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"ca2d1c3efa6e66e7\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f1aba5e4a5347ced\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"cc571dbdd0b608b9\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"d140da8945a471e8\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"4010f10ce385bd6b\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"4242088a8e192b4a\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"7626b4490a97d923\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"1d840478280018bd\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"30f5bacc72216d07\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"782d272a8685d701\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"2599ca15ef80821b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"cc1b77c914357768\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"4c3dbb259959b8b3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"3057fe4a60940ef5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"f763e42e395849dc\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"2244439037c704bd\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"b03345adb1b8afdb\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"a86e113f6d3f1fd4\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"e07d83cbd25bcde7\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"5856075ac339e108\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"f484699642985c64\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"289210375c9bc825\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"12b18727d1748df4\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"7ae9fa2109feef0a\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"b87da552260f5458\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"2ec8dd99e72ca9bb\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"5131f4f351c66262\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"181cb9ff34509798\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"fe88d2d47b3899ff\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"028b546b90ca235f\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"cde0581129cca898\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"264530a358b46e56\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"257c2c31f9a59a72\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"57f6bc3be1a7bd9f\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"91cb578c57531030\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"b3702e3a3176800b\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"336046b496aa7043\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"73d58c56d39715a6\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"05540a0a7efc1ea4\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"a123463d3b4456c2\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"da6209c0d2275bec\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"7dda9259e94e40e8\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"37333f6e088e7bf0\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"e80eb06e28e87925\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"640f38a3eb703e21\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"eb3a44fd2f7670c2\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"6956d47b6790a418\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"12d570f471320a77\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"9ff3fc72c5a0672a\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"21862e1ef2292fcd\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5e866ff0fce3d2a1\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"1b54978ba4251c30\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"d4e75eeaaf0a125a\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"9ab3cc0515862895\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"6ac2f3df37c66e1f\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"6a285233522f58fb\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"d9e63554deea20ca\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"cdeddcee77954d73\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"bc7a247b71e416ab\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"79ccf090bd425c3c\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"f40b29cc784eb68a\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"761c5c0b8d03b163\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"162379063f624675\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"9a6b515c7cdda8c8\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"25ea6bec7a0e4669\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"a87150ccba2deae2\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"e28bc0ff30f58072\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"5b86ea15b8573d60\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"78afed564e365296\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"cd660c71f0c97ead\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"226ddab92e8e2cdb\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"1faf96b8840915de\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"55215a834f8cb6d9\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"2e01bc843560bac1\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"564a6feaa0152442\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"8a4461b058467f7f\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"56e088a003e1c47e\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"3ca93ee1572245cb\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"adf65932c2c0f2a9\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"38a101d813d42df0\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"dd16be67761f62a3\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"dd3fb8fe0a70a1f5\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"e3fe4d7b06b9b899\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"576e67d01789b183\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"4391b1abeae6e589\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"def3995d041adac9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"41661e1f7c61ff07\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"5eefd18b253f8396\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"fd6573a8c35c064c\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"31478586ebded44e\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"c60b6ef13fbe1535\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e63d1773727ed1b8\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"68cd146cdb69d70b\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"1e8347d88700ac2c\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"956978136b6b0c78\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"2bb59bfd07144895\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"ec78b0ea474809bf\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"f4d91c3c22b6d18f\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"b6255fb7052fa0dc\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"ec1c4f4a618d194b\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"ea209ea177844acf\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"1ad1582ff9e8de82\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"df8bd3d7ef525cbc\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"baaff3e4b498942b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"5a932576ef552adb\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"2fb6db077ebdfa16\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"4a7ba3d95a696e1d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a522e3ca9d4067a8\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"b526cb80b9f8c8f3\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"86d4edced702bb4b\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"89394c79602c853f\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"de8160165244939f\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"b28300a97180c1e5\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"534f26063ed2289e\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"5e7baef6ae5c14f1\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"51f1b900e4be2cd9\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"582c403307199dce\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"f21c4d3742dfe2f1\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"5d30e48cf837779a\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"e0535d673d647dfb\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"83c638f002ecaee8\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"adc8e5de3639a891\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"2a0982ef9137a5ce\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"ef29c2bee3cdb3c5\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"4d39fc85ef152abe\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"bd0df92fde209c5a\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"7999314dfb9fa007\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"9c32f9132578f97b\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"12c83c146c5dc27b\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e232c76255ae1fd7\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"7a7245f875963d39\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"7a3c2bdf30d37a71\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"5e204a71c0cb797b\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"69c6a03e2f6645ca\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"f7ee0f8326800980\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"d8c8b714ca8d5865\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"c9861435b35da06d\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"ea0267e75ce7ff04\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"dc8c2c1cd920f638\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"6af37063d7640372\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"773430e482789af2\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"09cdae833bd7f4cc\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"bb27590482fcde35\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"11506454cfa42180\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"5e3978e28b4979bc\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"4f3e0ce59b25498a\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"2330b92ea252ba07\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"4681303d4c286512\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"e33f6c14c597a711\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"e0dda1f4829a8a72\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"486ad0fc0914cbbb\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"4ac93ce24c8d8de6\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"1f47ce61c3b5765f\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"9123855a20898306\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"506efcb830aef47f\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"95190047a1212b6d\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"bb38603f9f510105\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"1eb93968814ae7f9\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"4963a486a125e44f\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"e958e067a7f6ddf0\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"0f1391f70150a1f7\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"d5b3e659b70582c1\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"ff77f11749058072\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"9831b0a34e61a546\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"650e42df814f066c\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"677f352879a9310d\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"fbf4de84a4eff740\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"46b43d2225c399af\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"4ef5c27bd1e48fa1\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"78ae8dd80ee2fb8a\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"f37dfd21440b74f8\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"71385c650cfb8a9f\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"d1f78e9aa780d017\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"c735eb90635c11d4\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"00c8cc36bad8492b\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"5b656f02d951be39\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"7b54b9bc9541f93d\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"2e912e682f0feeba\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"8d71b3d20274d76c\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"2a99ec44b779508b\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"4fa98319c34f31c0\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"742499bfc235ad3e\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"121f6991381a0be5\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"c5b439538a24b0ef\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"a1a59c1c4c4c8824\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"6c0777c607b63374\",\"/knowledge-medium/src/plugins/geo/index.js\":\"04e77da3f707c8db\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"20c6136e9f405c15\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"83fcef10f6953b77\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"78cb90a330596f79\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"331159321451c223\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"7149a10c6a14810b\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"ca74d853c4fdada6\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"26b5e77ceae44178\",\"/knowledge-medium/src/plugins/geo/query.js\":\"1ce89505812e0c3f\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"79f0409e34d2755d\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"d33e12994add70ed\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"899bc7503c902248\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"294739077249a7d1\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"eb022e951ab9d20d\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"0e612c328677a858\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"161fe2f0a9ed2cfd\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"7347f32c4c47a9a3\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"b88c63156266df4e\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"81c0c5c2bed5d13b\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"2bdae0509221aea9\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"ec21497d0d2fba31\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"33525d4527065f85\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"93492d536fa71163\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"e8c06b89f27622f2\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"880a5b6bb8d707d7\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"a737c53cb41c8f03\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"91f8196c654b7a84\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"fa0d43a0681a8ec7\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"66ffc592f6f2fbae\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"ca6293dd83d8ea7a\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"b6e37bdac3c24abf\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"b808d9a46fa6a783\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"c3bb8b108bdb24b5\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"0c0ba894401c9be1\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"6b681db391ba0510\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"e6d366a89d63b283\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"26e8f89198b1824f\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"35ec5b9a1a073dcb\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"d95cffa942d03f5f\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"6049eff6f693079a\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"7b4ed30deb9b8fcd\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"d04e9faeca376d0d\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"12842839890e73df\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"a15875853ac3f7eb\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"621c73824de548bf\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"4729ce2252d39f06\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"0033959347432fd9\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"f6697111a0176e60\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"714012c0ad610381\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"fd8fbb89bb0b61f3\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"140373ac15b074c8\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"bbdaeeb2b8dd52ea\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"da5e90229cbdae5c\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"b02dab5a3fa48c5b\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"55f945822a3714c8\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"de98129a9f03d925\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"764f46cedca7bf50\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"ad3081f2611d6b3a\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"f56ea690b33b8b40\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"289c562227632f1c\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"8b7dcc4e114840fb\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"0bc14d92be774637\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"0053d5a7db3e1740\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"52e193c58756cdb6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"45114eb47d81c7e0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"8784940131b5c956\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"df92d96edd7be782\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"f477025a23f28031\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"644baf35efa1bdf3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"e7cff12c1765f12f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"72e8cff3baf1d5c6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"f79ec385c34be954\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"8d2d0ecc89f97d56\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"3fec8c104b05a6c0\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"941359afe6f7be38\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"586587234776fda3\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"dd8bbfcd731d75d8\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"51a5d97857d9a1e5\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"96299d5bb67a9b36\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"8b09c5c2e716cbae\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"5e810f2025d8f546\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"3ab8d992835a6e5b\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"9a8d0eb515796ad5\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"19ea5f826273000d\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"058dc9e6868cac22\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"9ef9a5ba73dde8c8\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"b7b374a6d0362729\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"e361b82d45f17a7d\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"23799ffc88e9228e\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"909da9c983584a6d\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"619ded92bcfdecaa\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"3316e0a916f6d890\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"b88d7e43b308c6e1\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"c296f18e560ea8be\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"660fd91aab7a84f0\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"6439e81c8511527d\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"94dfe83f546444f2\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"c23bb50df66973c1\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"dcedad5e74901573\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"e88410ade5f38e68\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"1b6e280bb937f9a6\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"fe0d647c30b84e13\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"f90cc6c277a701a3\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"350dfd38a8d9bdc6\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"467ea6308e729871\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"7b4b267362a696cb\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"a6ac6aac0fe4360c\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"c929f73df040445d\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"d8127a49766f6606\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"0b9510450ecbbddc\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"b0a39a488506da8e\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"d05fcac3725d174f\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"a42144dcfa8247aa\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"c72ce8b671fe2430\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"f89dcdad709e451e\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"feff3193406a56bc\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"1cf0537ab5ce36e2\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"df2d90eb00b5b868\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"a6231f48a5e03d02\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"d9ef6bf2e663f115\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"8100d2c525afd95b\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"20a1617b61c27fb9\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"7c3ebdf12092ab71\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"776e1072674c2769\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"7289d80d0432b899\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"8a5359177efe87c2\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"ea8de81ba1f770a7\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"c76689ba8e8e7c31\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"f36ce5bed913e85f\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"a6fbe5ff8c2b2831\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"48554d4575944752\",\"/knowledge-medium/src/plugins/recents/index.js\":\"e3c10fc246f21e1e\",\"/knowledge-medium/src/plugins/recents/target.js\":\"fbad1736fb729ec9\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"ba60c607c25ec6b2\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"44c5f52ed358af26\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"a736bdaf4fbffab6\",\"/knowledge-medium/src/plugins/references/index.js\":\"e3a3d9e8d518300e\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"dc6e79ba2d8d81ca\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"1cbc0d629fad3cfa\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"07e982e6c9552ded\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"030ad464ac5e50c5\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"fd0c5e9c69fd7403\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"1fa2cdddef255b2a\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"40e5959b49615d5f\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"17e428eb7cb125e1\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"3f1828714b067580\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"04d276aa1198d93e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"3f2b2a1ee89704d7\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"2d6f064089588bab\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"c19b5e551484e343\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"7e00879823b30152\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"5ee4d5ada3ed2336\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"cc7eae94f1ab5ad9\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"cea31ae2ea97ecc4\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"41d4ff1bd24c8449\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"ec9534898b0cb800\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"361ecd956c2bc1da\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"a8667c010cf2394b\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"a3aa0c6c6ac76d8e\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"886636d373bfe500\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"047ce935c72530de\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"74823a88608ce283\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"06f647a4e213c514\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"37baef67e8b8ba2f\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"e0ad9b96a99fe67b\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"87eb5f2a333e7e38\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"e2934439b5157d45\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"77827d586e17a517\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"5beb6b15a3c41c21\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"ba70943ecfaf9d4f\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"10082269727284c0\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"535b66a773c0adc7\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"a7f9170875bfec3b\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"546c93e157b6a43b\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"ccd6ab75c3e90412\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"726f8d01da851311\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"eedfdb7626c2890c\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"0113a1050c0165ad\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"789183aad74ecdb1\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"2d8661e6253311a5\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"ed869e12ba088b2a\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"a4071b0e0165a4c4\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"c2c832a3459d34c8\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"cb06b43c8ea4a3f4\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"2e5627005cb6fac5\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"ead0e7bb0c087048\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"52b1fb14d549a5d8\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"b93ec5ac135c023c\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"c1f99fe2dde0e6b8\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"1bf399727552467d\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"ec3478c0a8b72b12\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"81c95208fa9fcaef\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"356cb88269feea6f\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"d259ee7dcb638722\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"11d0d927ceeadd47\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"d0f438f40726a20d\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"ab172621ddfb5608\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"51d2ccde8da3c224\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"cb80bddae74a99bf\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"0582dce330c0fad1\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"b1438d510e526ba1\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"a87871355b92432d\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"38d68624dac186b7\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"c48b0d579c7db89d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"de7c777f038da99d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"6e031c176c7699fe\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"65e77a56bb5a4b1a\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"8afe4b2f1069dcc0\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"0762b83f3113db30\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"abe3b33abd90abb0\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"848ae98b43b17fc3\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"e11f42956a3141ba\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"92052f63e0991dd5\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"7a95653f82f91bf1\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"bab9a5194396b162\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"d1bd25ff757a8e77\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"e6ae0bb206444971\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"99af8544a71ee52f\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"eb0ef9c8ebced635\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"9f110d1a20d0634f\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"ac178f6b09c74bcb\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"016bdf63066b41f8\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"855dd581cfd837e1\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"3ab16a9b2aa4142e\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"a5867bef8246e85a\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"727292303249bbee\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"81c632e94940d0cd\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"c0f7d72a13868492\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"0e42f530b76bd3c3\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"ae63ac9e3c30e0bd\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"4aabd36cbb1df05c\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"3320a909cbd64458\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"5d88abd271d29d21\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"8020ee68e4137648\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"72748b874e345b38\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"77aef2c750332c60\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"59750e5bc8306733\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"0d0e2c84f7a40580\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"aaa60a7a6ebf9d18\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"2eb2da7b82ce5f52\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"a1e8c97b573679ea\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"87bf19281ecea356\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"11123161c0d95fde\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"dfa181d69a659e0d\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"94220d0ee9e7b749\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"9a0fcbb5b9b63b9b\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"2813652265d9f1fb\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"afbd90771f76c3b9\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"7325b1805f29e75b\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"07e61d2f53b9aa24\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"5eeb2d12a925fecc\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"01c8745f4958aae8\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"b56b67581dff3da7\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"43227861594602e4\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"95e85fb6664c24aa\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"7db6eb28ff068968\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"e87d47262e0514f7\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"ea56dc3be6333a84\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"e9e9c1ded736225e\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"ad4494592d61e5d8\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"ef5f87b127077125\",\"/knowledge-medium/src/plugins/tables/index.js\":\"1b7469adaeb585b4\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"ccaaf7ce31c6debc\",\"/knowledge-medium/src/plugins/tables/model.js\":\"6cc060da68f2b15c\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"dc01ec16492a82a6\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"1702e2ce4e24f3d3\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"6a1408ba6bde2c0b\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"1ee2ab656eec90b7\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"ba4ca3daf54f45be\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"a5860a7345858ba2\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"2b999705b3bf7988\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"721124a8be302bcd\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"c54aea4964adb24b\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"39266a710e439cac\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"5bd634f4c1447216\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"7f825cfd250f8c90\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"99775d8df8eacf84\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"23f828a7c8a7f5a9\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"04fe4dbf8f947afe\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"dad248e91acac438\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"f4f5fdab59995795\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"3b35b84762a09e6d\",\"/knowledge-medium/src/plugins/todo/index.js\":\"316aae808771b0c4\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"9cd6ac36e386abbe\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"3438cf88598f3f9d\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"d1f8981b4105835b\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"49093f83cbea56f1\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"7b81b7ecdb0aef3b\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"d00dceb2bbb7dc6d\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"06c68934db2bfb6b\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"8aef08ff4c7d0672\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"a28531a1f98f8260\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"7283ab5c59ef4fa1\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"d13baa6016dcaf43\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"2014568847102fc5\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"1b48f197d9e102d0\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"0d062ece1ee18b14\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"7f7ead4c1028ec23\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"8da3defa40f67060\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"2533390e4caa6cbc\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"1af362d510e89cad\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"9ecbc511bf5925aa\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"c4506edb68e618fd\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"13e63d627da39711\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"c6ba758a9f955411\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"e23e56bf0eb15bcf\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"5d5fc1a0513697f4\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"bd678b5ae3e0b8e2\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"4d600578c5a5640e\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"61723039e47929e3\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"89419960b7c2be09\",\"/knowledge-medium/src/registerServiceWorker.js\":\"6dc1a002a7689cb2\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"1b8618365e34b7e0\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"c8344d5a8e78ad25\",\"/knowledge-medium/src/services/authStorage.js\":\"39cc6470fb8ed3f5\",\"/knowledge-medium/src/services/powersync.js\":\"dadcc61ded1863b8\",\"/knowledge-medium/src/services/supabase.js\":\"61021662bae1d78c\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"b9d62939bc1b5c2a\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"4ad9c27e7a42e9b5\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"9ebab6ce3e984910\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"e31d9f0a15cb019a\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"4debeae716b104c7\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"a9099f71435a85c9\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"49da1fd9b8f7e323\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"02721eb82c921f5d\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"699190c8d378154d\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"705538356e23d1b9\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"28c4d63dc3534979\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"3ecc35659483f601\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"b552fd7f68598b43\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"8c80d3de80c9ac9a\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"aa319539080c030e\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"44345440f142be5a\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"1a768092613cf151\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"5a25d2436336d919\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"a2fd08e816fedd69\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"7854b77dc9c921c3\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"1ccced452ae4a5e4\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"fec9014c7160a39f\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"643828e4af93dd32\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"91b8c6635f9173d9\",\"/knowledge-medium/src/shortcuts/types.js\":\"45ca23414deca0aa\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"deb1f9bc447a64d8\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"0f749cd651446f86\",\"/knowledge-medium/src/shortcuts/utils.js\":\"3d882a371b26676a\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"3ebe4e0e842c1a29\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"0cab3e8f25a10346\",\"/knowledge-medium/src/sync/byteTransform.js\":\"84e4a82e697fcbf5\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"80fbd2173c8640e9\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"d455e647b0e89753\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"5e46333de88b1ec1\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"3228ea9cf47f6059\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"b423ca65c6fa3999\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"5c37131d633b8a54\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"078c303b5c6677f1\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"660ccff45809877a\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"22b1e26b424deb5f\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"adf86dcc9421bb30\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"75a16680cdca9f8d\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"55eaf2e2a6419458\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"5a811bfbf9b15cfc\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"1ee672e700da6095\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"75e957600ffabf4f\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"ac0201462b15f28e\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"c0ebb83b098ba026\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"186d2d342b8dc315\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"4dddb5d79d007c79\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"adf59cb0a2ca7493\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"d07ebd2f387249b2\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"769289294176c545\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"37e00a892cd181bb\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"dc768595bd4f6aa7\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"868f180cb8e0b1f5\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"eaa6f3646d2e90f3\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"b119280dd3cfcf53\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"ffe47eaaaf514e6a\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"267824537d0a6049\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"fb25afe7a4acbf0e\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"cbefcdf7f77233d4\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"0f7c04f0b60de5a5\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"6880f4fdd55db4a9\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"1290d502734d3d09\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"53c537d48d2ea679\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"2a0dcdc7e63ce4b0\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"fba184ad0d69de6a\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"6e39053fa89d7f37\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"318970b50c88b20e\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"33f80ac804ba51f8\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"2a09d21f73e98107\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"b8011f5f1d734b32\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"4f483b9b460ba329\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"6d881dc19db08940\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"027422a500cae9f2\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"4167216e1fa63430\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"e97a4286ea31abb7\",\"/knowledge-medium/src/sync/transform.js\":\"8e473c2ad2807fa7\",\"/knowledge-medium/src/themeBootDefaults.js\":\"8ecaf6b0d5814ac6\",\"/knowledge-medium/src/types.js\":\"1c7b493b6c4d4efb\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"26b236edfd5fe569\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"064fd508d40ea0dd\",\"/knowledge-medium/src/utils/array.js\":\"b47fcb162fb6e300\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"a2c06a748e8f8611\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"8ce1bdab0cdf2842\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"b41134142aee710e\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"d4040cce427a2ab0\",\"/knowledge-medium/src/utils/callbackSet.js\":\"85affad5c6d20150\",\"/knowledge-medium/src/utils/clientId.js\":\"7ce5c54d27e2487d\",\"/knowledge-medium/src/utils/codemirror.js\":\"b67a499a11eebdae\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"aeada58020b3b335\",\"/knowledge-medium/src/utils/copy.js\":\"780d54c9beec8a5d\",\"/knowledge-medium/src/utils/crc32.js\":\"f3e539d13835283a\",\"/knowledge-medium/src/utils/dailyPage.js\":\"47381ef40808bb89\",\"/knowledge-medium/src/utils/dbForensics.js\":\"fbe06c3d5fd4b03c\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"798ee14620dfdd04\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"77a66d75e1ea434d\",\"/knowledge-medium/src/utils/dialogs.js\":\"4d0b2e3ca0852074\",\"/knowledge-medium/src/utils/dom.js\":\"13e673433e131e65\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"1546177c46e11891\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"019d8d9bd04a950f\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"570582d9f3bfa22b\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"43b1650b8cf9be7b\",\"/knowledge-medium/src/utils/flipSlide.js\":\"999cdeab472fe413\",\"/knowledge-medium/src/utils/fnv1a.js\":\"8cabc0496ea45705\",\"/knowledge-medium/src/utils/formatBytes.js\":\"6b339cd817ce5dc6\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"202f6521c03b8088\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"3fda23668d65993a\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"ee6e0062fb3bc7c5\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"1a9740b8f4176cb6\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"978547d3e2a2f577\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"b4814d2dee1edcea\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"ff821b1d7dfc0651\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"f198d16b30f9cbf9\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"0a4bb756ba4a0be7\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"606c33a56cc3580b\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"022f1d1d5468c0bf\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"630dbf171ca0b51e\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"647d09096528c7c7\",\"/knowledge-medium/src/utils/markdownParser.js\":\"fec43d864d57aa41\",\"/knowledge-medium/src/utils/memoize.js\":\"042f8214ca95c07a\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"204dd7fa4aed29f2\",\"/knowledge-medium/src/utils/nameList.js\":\"d9472401ded4cd97\",\"/knowledge-medium/src/utils/navigation.js\":\"902cc3e0117a4384\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"550dbaa3fc5e7434\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"cf8c22f7faf4b34d\",\"/knowledge-medium/src/utils/panelClearance.js\":\"c6b46ad8b2d266f3\",\"/knowledge-medium/src/utils/panelHistory.js\":\"7c3120b034af757a\",\"/knowledge-medium/src/utils/panelLanes.js\":\"b9f72bbc47fbc8e2\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"626dae01be23de71\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"8fe178740896bc5b\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"067d40da2b54d540\",\"/knowledge-medium/src/utils/platform.js\":\"10dd0369fc03a7b8\",\"/knowledge-medium/src/utils/pluralize.js\":\"76fc4ff7f9d01a51\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"370deeb89101d3c6\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"c416aeeac27c06db\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"69d4c1a32bd8a759\",\"/knowledge-medium/src/utils/react.js\":\"34a78a718c52cb8d\",\"/knowledge-medium/src/utils/relativeDate.js\":\"a825144954394bc6\",\"/knowledge-medium/src/utils/relativeTime.js\":\"f786adee558fc01a\",\"/knowledge-medium/src/utils/renderScope.js\":\"88419e651e10f3c6\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"b175d3fb2e3fcbd6\",\"/knowledge-medium/src/utils/routing.js\":\"ce31e27b00248b5a\",\"/knowledge-medium/src/utils/safeMode.js\":\"64022eac85a0b509\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"e3edd20520357a16\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"44613ab285efffb8\",\"/knowledge-medium/src/utils/selection.js\":\"5be7e13271906040\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"3d774ddb1f322255\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"c7fe355eddcaa37f\",\"/knowledge-medium/src/utils/state.js\":\"fd516e6a008f7b85\",\"/knowledge-medium/src/utils/string.js\":\"591e33a0784892f4\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"920579e9b78d1d5f\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"d7d798ec99782d5b\",\"/knowledge-medium/src/utils/toast.js\":\"42148c2aeee8c675\",\"/knowledge-medium/src/utils/toggleStore.js\":\"56810c51671338c5\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"5abf6545df511e8f\",\"/knowledge-medium/src/utils/userActivity.js\":\"9fc9d2949e96f405\",\"/knowledge-medium/src/utils/viewTransition.js\":\"1439021e1081418f\",\"/knowledge-medium/src/utils/viewport.js\":\"81b3ad1cc10cdf65\",\"/knowledge-medium/src/utils/webLock.js\":\"2e7b3e04cac4b237\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"c0c4e06b1a46ab72\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"3db1802409821599\",\"/knowledge-medium/src/utils/zipArchive.js\":\"199bdd4c36406b55\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"f0bba8765e88b3da\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"4c02ffeb57fddc87\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"ccfad4c220bd7ef0\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"9eba6268186784d1\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"11d72ac8108106c0\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"1d5e9e259fbfd31c\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"6f6a5a8434e95382\",\"/knowledge-medium/src/vendor/react-dom.js\":\"013bf3017a7cee27\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"bdc01f3cf534009d\",\"/knowledge-medium/src/vendor/react.js\":\"def4f935baa9590d\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

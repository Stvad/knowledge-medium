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
		buildId: "13b234db7c75-60715f54",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"b954d9f3a5b54893\",\"/knowledge-medium/index.html\":\"b954d9f3a5b54893\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-DFmwaJf8.js\":\"932eb3a319c1c52d\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"deb3768727a22bb4\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-n1R270aH.js\":\"a082bae3c7e4bfad\",\"/knowledge-medium/chunks/FacadeVFS-FWvY07D4.js\":\"ab22cb0d371d5687\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-B3phLBU_.js\":\"61291d4183cacf16\",\"/knowledge-medium/chunks/MemoryVFS-B4vkPNQY.js\":\"8be2c465243721fa\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-mSBfWmqH.js\":\"f7f3b41eafdbc70f\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-C7ZpEAOX.js\":\"0d8c029238e3b286\",\"/knowledge-medium/chunks/Preview-D5sUCART.js\":\"002d9faf42613525\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DZTl2FNr.js\":\"89fb7f7ee10a636d\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-Dv4jBjwQ.js\":\"677ee75f8a83272a\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-DIehK2T6.js\":\"463761e267cfe6a8\",\"/knowledge-medium/chunks/freezeExtensionImports-YKjAh2fI.js\":\"abaee188ff5a1192\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-0GoMBDoc.js\":\"5451aeefe0fa0cbd\",\"/knowledge-medium/chunks/react-BG4lwMIE.js\":\"6d62a342e3076920\",\"/knowledge-medium/chunks/react-CCWL8kG4.js\":\"3425159fe3fe489f\",\"/knowledge-medium/chunks/react-CQTebD_u.js\":\"dc5b071739617871\",\"/knowledge-medium/chunks/react-CXC-kCFq.js\":\"7c8aa2d37ff0e9d4\",\"/knowledge-medium/chunks/react-CdmYIQJm.js\":\"6667cfcf97fbca42\",\"/knowledge-medium/chunks/react-ClAQo7bW.js\":\"f90fc5a60e082819\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CK8Xkp_h.js\":\"c273fad58ba940ef\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CRut7nUC.js\":\"56b7f82e48f3f2ea\",\"/knowledge-medium/chunks/react-dom-server.edge.production-jvtQGIjr.js\":\"283aa033a60fec49\",\"/knowledge-medium/chunks/react-lxGtvwcq.js\":\"bb7c88f91fd0cda8\",\"/knowledge-medium/chunks/server.browser-D6PKsnbe.js\":\"adf86f44a4dee603\",\"/knowledge-medium/chunks/textarea-vyLsJQUd.js\":\"2c45ac45a5fafe6a\",\"/knowledge-medium/chunks/ui-DDqAbgZj.js\":\"325eaf2c54080fcf\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"75e7777252b9a4a9\",\"/knowledge-medium/src/appUpdate.js\":\"0fe01974605e38bf\",\"/knowledge-medium/src/appVersion.js\":\"16cd3750f4673931\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"4066b7edabf160f6\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"ff114c6e9c92d649\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"fabe303deb4432ac\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"76ea3b7c75b6920d\",\"/knowledge-medium/src/components/BlockComponent.js\":\"bc7857ed3056a457\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"95283708e4a58b23\",\"/knowledge-medium/src/components/BlockEditor.js\":\"e2d7d533f7e21fc4\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"be498b93610d1c30\",\"/knowledge-medium/src/components/BlockProperties.js\":\"2149244e39cb5cf4\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"528a6c966b391d77\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"d85b45486a4d07dd\",\"/knowledge-medium/src/components/DividerHandle.js\":\"0aa1f5e5cd0740f6\",\"/knowledge-medium/src/components/DraftEditor.js\":\"382dd9de46bea8f5\",\"/knowledge-medium/src/components/GutterPill.js\":\"02782ef964151bd1\",\"/knowledge-medium/src/components/Header.js\":\"65b0aae4345d9a91\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"04a74b9dec2fb1fd\",\"/knowledge-medium/src/components/Login.js\":\"5c1949fced0d1a28\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"c600a9c806889262\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"b25386f049ce68bc\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"a971d87e7a4f11de\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"4deb444ce1736496\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"6dfd0a0e2e321843\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"6d0551ae1ed8ac8e\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"24757dca8636feef\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"9060e035cf457a86\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"a0fe52661c007600\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"356408a4b788d8f5\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"c256f49f135ad82f\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"58357fd23abe42f7\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"8416ea6b96654314\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"988412f9b6983dba\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"3442247726be84a2\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"0815f9de78833bd0\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"523d089293971fe8\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"3679864d9b760c71\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"83d7367edf40fa79\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"24381900ce99f330\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"38231a836b8556e3\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"824c197aea65f285\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"9c13606495f2f20f\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"fdb07546ddc2cde1\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"a640279323cb7d48\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"f8e3282739d55e56\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"0801610808689a8d\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"c403a6f177bbb92b\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"500cbb5475ea1569\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"6b3daa3dfa468e8e\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"5831233c3c789998\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"7ba80b7b96cf5fae\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"e4157fbd2af30f01\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"9d5ac3d667dafd8d\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"b0e1cc6b0c644be7\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"afb8df3457cce831\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"1e86ad325bdcf255\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"ac0a057b7ee889f3\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"899e8b1e04594f40\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"dcfbcfa54609610f\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"9a0491b9ce85c360\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"92aeebb26320b5d1\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"382532fa2be1bb4e\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"f382bea1f1e7495b\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"c8a7fa6f13490579\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"07df164592506e83\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"11ffdd12e3b605bf\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"50403d31bacfaf75\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"0c735f7c0e9209e2\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"c40f3aa6e4eda6fa\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"336e4329e8dfa543\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"095e8110e7ee5568\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"2912ce578629f566\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"8a12bfbcb52b33d2\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"080e2a070b14e213\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"92cadd50c0d8afc1\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"b0908e025feb5bb3\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"baf456f4eec4b7ce\",\"/knowledge-medium/src/components/ui/button.js\":\"5c2035fd56acdd92\",\"/knowledge-medium/src/components/ui/card.js\":\"137d568e519fdd7a\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"8d540e2e96546721\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"44143e88ccf241a6\",\"/knowledge-medium/src/components/ui/command.js\":\"41e9fea0cbad67ee\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"ac087c1cbeb8c7f2\",\"/knowledge-medium/src/components/ui/dialog.js\":\"d64ea429c5b60a64\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"f65af55ada04ab80\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"dd8d9eed08b63160\",\"/knowledge-medium/src/components/ui/index.js\":\"1d90c0fb8025ab0c\",\"/knowledge-medium/src/components/ui/input.js\":\"49a8d8327b6540f7\",\"/knowledge-medium/src/components/ui/kbd.js\":\"7f35c1fc5132b149\",\"/knowledge-medium/src/components/ui/label.js\":\"c10c87ac6d1a6ab5\",\"/knowledge-medium/src/components/ui/textarea.js\":\"189e364d66e80544\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"3d65ab21e39ab669\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"a54a716cd7c2b668\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"17eaac631123c6d0\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"150de13453524f2f\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"7586a09d37408244\",\"/knowledge-medium/src/components/util/error.js\":\"9841d4037b88c890\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"a5225c4c593945a1\",\"/knowledge-medium/src/components/util/suspense.js\":\"b608ed47586b36dd\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"096d3b5b4673a9c0\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"56e51302d794112e\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"9149eb48e3f0e1a1\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"e18848948c37a0a1\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"2a5117491d3a6c0a\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"ae96f32ff7847256\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"43d470aff27312de\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"cd35be651fa5013d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"b55a6a787a962ebc\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"7b02b3dc8238dc9e\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"e790ee9fd2a6e8dc\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"ff5b3fce1370aab9\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"ad63a788a2a36393\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"98e43ede439896dd\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"c8272ac6c62445ef\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"6ac6f94ad201a936\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"3415c6d6b5621e11\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"8c9a886d747d230a\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"fc9422367e150796\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"49849b9fb274fd19\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"58e99f15741e370a\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"41ef1ab089f33e99\",\"/knowledge-medium/src/context/block.js\":\"f785d1f31f610ffb\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"a76cf6a66f056903\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"cee61017d500694b\",\"/knowledge-medium/src/context/repo.js\":\"9b712f2eaeb23107\",\"/knowledge-medium/src/data/aliasClaim.js\":\"dbd361ec70168410\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"ace6ab115f9d6ee7\",\"/knowledge-medium/src/data/api/blockData.js\":\"d969be6aa0034df2\",\"/knowledge-medium/src/data/api/blockType.js\":\"91fa6e86ba3ba532\",\"/knowledge-medium/src/data/api/changeScope.js\":\"a28c5c511cc25c7f\",\"/knowledge-medium/src/data/api/codecs.js\":\"141a60a0cdbcbe6b\",\"/knowledge-medium/src/data/api/derivedData.js\":\"29fe100248f653f5\",\"/knowledge-medium/src/data/api/errors.js\":\"4309dcb03888fe6b\",\"/knowledge-medium/src/data/api/events.js\":\"99a34d9e8fd7d0d0\",\"/knowledge-medium/src/data/api/handle.js\":\"18ae52cdee8cfc04\",\"/knowledge-medium/src/data/api/index.js\":\"a6368b77b3a19f94\",\"/knowledge-medium/src/data/api/mutator.js\":\"765ba2eab2841134\",\"/knowledge-medium/src/data/api/processor.js\":\"44cc122300fe13e8\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"23a3018059c754eb\",\"/knowledge-medium/src/data/api/query.js\":\"a402e96f172742c3\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"6973b24e81f0e67e\",\"/knowledge-medium/src/data/api/schema.js\":\"18ae52cdee8cfc04\",\"/knowledge-medium/src/data/api/tx.js\":\"18ae52cdee8cfc04\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"77da25bee48a8ed2\",\"/knowledge-medium/src/data/api/user.js\":\"011004197aa786fb\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"100c311b0b13a661\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"1104f4cbfca170e4\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"a97e4c848c5629ac\",\"/knowledge-medium/src/data/block.js\":\"006c5dbfa7be4754\",\"/knowledge-medium/src/data/blockCache.js\":\"030f25c4323ef6fb\",\"/knowledge-medium/src/data/blockId.js\":\"c5fbcb116fe9ebef\",\"/knowledge-medium/src/data/blockLiveness.js\":\"df2e5aa85a059855\",\"/knowledge-medium/src/data/blockMerge.js\":\"9662371212d9f472\",\"/knowledge-medium/src/data/blockSchema.js\":\"8159e36c2d64c6cc\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"0c28d9c739c38392\",\"/knowledge-medium/src/data/blockTypes.js\":\"2ca1aaf3719adb72\",\"/knowledge-medium/src/data/childrenView.js\":\"874cb7b0393f670a\",\"/knowledge-medium/src/data/clientContext.js\":\"6f54a8ed5f0f03ec\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"1fa8f83419612ea4\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"687e4edb6be175f5\",\"/knowledge-medium/src/data/derivedIds.js\":\"5a59ddb850a3f418\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"ffc0c5a1eed6ea22\",\"/knowledge-medium/src/data/facetBridge.js\":\"bc67e3a4e74d88b9\",\"/knowledge-medium/src/data/facets.js\":\"7991675175617ef5\",\"/knowledge-medium/src/data/globalState.js\":\"25d4b82bc67e4c82\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"92631773f22cacdf\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"55f085c1225ede8e\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"b7cc2c4865849da7\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"5c14f9e5d16a3e64\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"72b7ee5d9ca7b743\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"368d717ccab5264b\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"e435c416515b7b7d\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"1c934b1deda106e9\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"c4bf1d07b0fc7776\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"cea4e587aadb6567\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"ecfe505178d3be00\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"5db6300b0f4c8e51\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"be43a1cf87e9c413\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"881f807263c47782\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"1ea76f828f983d1d\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"c23076b6a75ce46d\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"40075a7f00de35a2\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"2b302d26ab824b0a\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"57044a1d0ce3d5f5\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"5d6d664526461549\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"163eff9ed6847b85\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"bb1bf79094d69842\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"40545c65f568523e\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"f40a93f35da412f3\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"250d1a1a1669c548\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"034428018689940b\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"93a35d3b05c2d4e3\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"6cc66a117b8346f6\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"3ce177d9461013e8\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"3bc8ee31d5b63cb9\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"a5ea0d8cb6581a9a\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"9b605fcb56c2374d\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"c4f46c754c04af2a\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"49e965df60d89ccc\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"f4c6acc49ba2394b\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"6554472dac1e5873\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"4f4542103d5a5f84\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"d2174d308a3fdbd5\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"7ab8b4c6f9d98982\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"da2e2e3428175f85\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"f1b04bdc162458e7\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"7b080311c4f457d3\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"9ae0e2aa4e472efc\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"2fd4dcc7aae23f3c\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"3a7b10cb602a8b15\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"433f03a5cf24ae69\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"e8957e5d673ee76f\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"3a7656973e340d68\",\"/knowledge-medium/src/data/invalidation.js\":\"c89460010e7bab53\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"7626ca22ef907c36\",\"/knowledge-medium/src/data/kernelPage.js\":\"a3b375f1f10093b3\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"9c0d1ddbd33484fc\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"4795d27b686ded18\",\"/knowledge-medium/src/data/localDbStorage.js\":\"ce8e9e875b9c8a5a\",\"/knowledge-medium/src/data/localDbVfs.js\":\"70471d741aa8570f\",\"/knowledge-medium/src/data/localSchema.js\":\"0e7e9b9689c69731\",\"/knowledge-medium/src/data/maintenance.js\":\"0106277532e55453\",\"/knowledge-medium/src/data/mergeProperties.js\":\"1cf175ba0a682ba8\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"c6c2cf761766ffbf\",\"/knowledge-medium/src/data/migrationsPage.js\":\"6b9ad1cb16579e3e\",\"/knowledge-medium/src/data/mutators.js\":\"0506efa8a7037140\",\"/knowledge-medium/src/data/orderKey.js\":\"c9683af1802f5ce8\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"d478b27f836f3538\",\"/knowledge-medium/src/data/outlineSurface.js\":\"0bf9518e6098fc66\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"db2131744c7300d3\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"161185d48398906d\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"ebbf108dff5bab6e\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"a16854a993bb643b\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"35f1fbcc4051d7a1\",\"/knowledge-medium/src/data/properties.js\":\"12babbe0c71f08e1\",\"/knowledge-medium/src/data/propertiesPage.js\":\"8e709a563ac8741b\",\"/knowledge-medium/src/data/propertyChildren.js\":\"525c2057e110a722\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"ed934c70defd2ef6\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"53221b464677de62\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"9c418bbbcd1ad9f8\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"0366a8693f732f68\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"429fddd8e34cabb7\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"903df5e3f434080b\",\"/knowledge-medium/src/data/propertySeeds.js\":\"f42311aa7ab67540\",\"/knowledge-medium/src/data/recentsPage.js\":\"2416f0b49bbe0b0b\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"9723f281f43b3911\",\"/knowledge-medium/src/data/referenceBlock.js\":\"312be4afac554602\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"d87b67191897d7b4\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"6eebf7e8751c7001\",\"/knowledge-medium/src/data/repo.js\":\"820abb92e0e5e370\",\"/knowledge-medium/src/data/repoProvider.js\":\"4de4e34ec805e0a7\",\"/knowledge-medium/src/data/rowProperty.js\":\"fc548140843c4192\",\"/knowledge-medium/src/data/searchFilter.js\":\"60baadcd41002ef3\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"f657fe42bf979001\",\"/knowledge-medium/src/data/stateBlocks.js\":\"6c891661e3990da6\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"309427ad70801293\",\"/knowledge-medium/src/data/structuralInsert.js\":\"c6ee33fc2d84d777\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"a75ca0a858d576f0\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"d90cb57542dfc087\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"852fc72ac1d97b76\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"b3c550658ec95098\",\"/knowledge-medium/src/data/targets.js\":\"531fe146ffd55928\",\"/knowledge-medium/src/data/typeColors.js\":\"56268f13831db0e1\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"e51e24d8171aba20\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"7a5fc777944d539b\",\"/knowledge-medium/src/data/typeExtraction.js\":\"f2b8ac6e900ffafe\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"cf57f00b4e445f45\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"d7791a0b8e0638d1\",\"/knowledge-medium/src/data/typeSeeds.js\":\"5a862ac2c29f9844\",\"/knowledge-medium/src/data/typeTagger.js\":\"80937085fe449cee\",\"/knowledge-medium/src/data/typedRecords.js\":\"39a68719378e0063\",\"/knowledge-medium/src/data/typesPage.js\":\"ab89ed4d8a9c3810\",\"/knowledge-medium/src/data/userPrefs.js\":\"fab5308422c5faec\",\"/knowledge-medium/src/data/userSchemasService.js\":\"513dc0f5fbea6307\",\"/knowledge-medium/src/data/userTypesService.js\":\"cd0db3455452a5de\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"737cb3d098e53b70\",\"/knowledge-medium/src/data/visibleChildren.js\":\"eb665deab6213a5e\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"10e5c61c99053b6d\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"be2e582ade08327c\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"db67a1dcfdeb2c41\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"0656c9f86d80c919\",\"/knowledge-medium/src/data/workspaces.js\":\"9ce10acb2dbcff05\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"af8a5daa376c6dbc\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"25c821a1821f9a94\",\"/knowledge-medium/src/editor/atTrigger.js\":\"f613c59fdd64766c\",\"/knowledge-medium/src/editor/autocomplete.js\":\"2e6f4d99246299fd\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"8bb5b6e79d8587f7\",\"/knowledge-medium/src/editor/contentFlush.js\":\"63f43b9984afe333\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"db4d553aaef79324\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"28a036b105f28775\",\"/knowledge-medium/src/editor/insertImage.js\":\"2fa3b1cc28d0ac27\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"e4843f8e9da93b00\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"1dcae041bccd3802\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"0421a4bbca9e6a7e\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"bb91230a0d9d483c\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"4a8fdfbd3f36d2c3\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"5c267b6a80f3a7b2\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"a985f887244feaa0\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"c0e70917341fdd98\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"687f10a132650bf8\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"31ea5785098e335f\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"a764012c8fcf869b\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"ab1a15ecc1745756\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"f0a5be84877adb8f\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"61f9ae6431d8b2c8\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"1ab5dff8a507c184\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"07c09508ba47bead\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"2e4e8e5bfb5d8e71\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"ea814a116d870135\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"eade567e81039063\",\"/knowledge-medium/src/extensions/core.js\":\"9a0ea90ec75614cd\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"44c0e1b56683383e\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"0c877d37103eb6e2\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"ec8a4ec7feef5b77\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"b05b9fdaecb354e3\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"874991b5d74ca3dd\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"2079722bffdb5beb\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"429a60adfd8e45a8\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"32a0ef5ac00df6bf\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"4564f39f62b80c2d\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"07bae0a7d67a0d70\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"a9639ab7c65336af\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"746b68ed19895ddd\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"675a594cdc24c472\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"0c9c80906421e896\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"555bbbf9698d4710\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"82dde7ce6d0bd082\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"3bda9f31764af6cc\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"e34b029ad6b0889c\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"9aff5069e1228e6f\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"987d0370b4e76e1b\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"82291002071e7dbc\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"e60d3e816f80cfad\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"5e6c1a58e770c3ab\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"e4c18babec9820cf\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"949ed7e43c7e15e1\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"5e8a304460e78451\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"acc67440902ad246\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"e5a91e635dd2d444\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"f7e1952e2000cfb6\",\"/knowledge-medium/src/facets/facet.js\":\"f7f86f2114e0b161\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"0f2d39536adc0615\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"2bc89db4f06d38f1\",\"/knowledge-medium/src/facets/togglable.js\":\"13d744344ec91901\",\"/knowledge-medium/src/facets/variantFacet.js\":\"307d528ae699cea3\",\"/knowledge-medium/src/facets/verbFacet.js\":\"ac3e5ff7d2e9287a\",\"/knowledge-medium/src/hooks/block.js\":\"2e3f164d78842d74\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"a5c82eef9994c790\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"dde14854d73c75e8\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"7954d27dfbd9c8ec\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"25827ca04f3a353c\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"6962d803b1710bd9\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"d45d474369333745\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"c582afb48ba56c0b\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"f5b2c556d8b73e03\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"970f567c3430e9d4\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"4325a50a855a2c51\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"49a2f216be10aa8b\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"ab144d4fa6d6e700\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"71b07b7ab098ed80\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"929c57609078de35\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"509a16a52afb1c55\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"e84c29a8d772d673\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"792c8e42f49db10b\",\"/knowledge-medium/src/lib/utils.js\":\"7f379858c028aba8\",\"/knowledge-medium/src/main.js\":\"38e62919756535a4\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"a84d9a9df55f990e\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"b9586b0a9e3a9e98\",\"/knowledge-medium/src/markdown/context.js\":\"196cdd33e107ae5e\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"dc01d92e143a26c3\",\"/knowledge-medium/src/markdown/extensions.js\":\"4f144f526ccc12f9\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"0ca39a3d19d064ed\",\"/knowledge-medium/src/minimal-editor.js\":\"8539a88ca41f99f1\",\"/knowledge-medium/src/paste/armedCut.js\":\"56d74494a5a41498\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"04eae222586acc70\",\"/knowledge-medium/src/paste/clipboard.js\":\"655975bc372781fe\",\"/knowledge-medium/src/paste/decision.js\":\"bb1feed3a07c6c0b\",\"/knowledge-medium/src/paste/operations.js\":\"8a5ef9975c422980\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"d2050a1d14a72761\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"fc61c0ea21a24754\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"4f8278998d817bab\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"25e32d2e3a312b87\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"2a5b84023b80f21f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"e30ecd1fa2c243f7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"ca8002da2f3501fc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"2d1a958f5d2374ae\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"930becfb5413a270\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"aeedba0b450b01e4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e9efe252ece83cc4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"1e4a09140961e42f\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"095a30550e2b78c8\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"fb89dc3c00a3ece3\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"f2d8787a7b2ef00b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"740093178141ac2a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"24fec692d4c5740c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"7e9285e5c580ada6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"1cdf8c0dc96126c3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"387d84e27e6885bb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"26b649d56fad10b6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"5f52c609dec34551\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"cb740661b47091d6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"f0bf82e5c3b2648b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"32bf83064ef75a75\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"0c8fe3854af7178d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"f9f394b7482e8b30\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"61e030574be3b1d6\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"a66cee5defc23ac6\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"0d8d01a4799b31c8\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"cf488a580cdff46a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"39defe3df935ffb3\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"dc9b92d25457b24f\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"e23a3dc67000abb0\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"f8170fd69031e5db\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"3978ae3156e45d64\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"58b5eba1aba27a0a\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"383bea0e48679f1a\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"4d130981e11a9296\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"c5ea5f2713a501e5\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"11b6aaa032af9c60\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"5eaf7b310bb9ad93\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"f8769ec572971506\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"4be50976f845ae0e\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"6decd2edb42588bf\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"6c8d136487702587\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"ef4175b70c496f0b\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"51561d86c06d91cf\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"cabb246537db8dee\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"e39932085cfaf394\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"f7d07edc9446a1cf\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"506e311f12845545\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"a8aaebbbd5afd345\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"d38486f2e9cbf70b\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"23e21a4c1cac0e9d\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"404d0de0e81e230d\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"a5a25f8c419cd8fc\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"f28601e11beaa79e\",\"/knowledge-medium/src/plugins/alias/index.js\":\"22a9d2f0ebe446e7\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"995675da2a064c62\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"c254ab1c74c64099\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"b20e81f61688d051\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"125b5fc91d149870\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"ad2784ce99f0a8c4\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"ffdd9957911e00ac\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"cbf8dc75941ed2e5\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"bad1616dd5c67a22\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"cbd12dd9f91a0f5e\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"95a41151f96efccf\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"1ef070e3eebf1884\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"68ba4d054f2bffdb\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"1c7999f8166c56fd\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"2639378ba12e7528\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"8e710254f88ecee6\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"ae916322ce5b5cea\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"9b017b2fa512387f\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"e4e5a48c2be65d8a\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"db6507e368981824\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"cbfb77143606b082\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"50612f895ce19f41\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"c4a54d7b42b40173\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"0078025f7850363b\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"9ae96965f52975d7\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"0d4a62e0feb73ea1\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"d25d12bb8144da2e\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"00c277c1ddda094c\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"a3df2d6a12904c4b\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"537a5e1ed6d3c848\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"f979ca17ae05c646\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"ebda7bcd0344db3b\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"5fd14d8b5ef9dd4a\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"da1beb5e33fd4208\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"6a4c2733b687bd0a\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"ef6c79f35e1aa14b\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"573398b65509e78d\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"07049dcea32959a6\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"e976cdf03f20f164\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"6e7643f71427eb40\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"b42bc3922e8711f2\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"84f282f91e69aa18\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"ec531d25e3276b62\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"0db53b1cf6035768\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"4f22e96e149abc7b\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"f2db90d90322e5f8\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"c46b262947ef8ed5\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"f405bb69a20c24ca\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"fdec8af3cb749643\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"3205817352a3d5ff\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"26b1a17c8e428941\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"2e808dea45cbe6a6\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"a51fc36c5592b9eb\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"3ed69bfe58a36fdd\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"53c4ffcb4aa4d9df\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"e233f093d71fd0f5\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"805c946b31b46d7a\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"70080ea3f16eafe6\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"26d546bf20d735d2\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"2ef216fa24ba687f\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"1cfdc7de638d161a\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"181e83c00e3db49d\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"08ab9a5a0e9e8798\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"80eb32c674834a51\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"15e28451b08a55f1\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"462f750ce4ca6242\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"85b4f967e6695907\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"fd9f87dc7030cdb3\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"7e64131f8364c599\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"819ef74c88cd993f\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"f00173edf0250a98\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"aeb99e2cf8c23ab5\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"8660431b23830f36\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"f86c6366fe0509e6\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"f3fd2ffecf74fff1\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"52ad58d67ee788e5\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"7fe34b4ceac03d6c\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"41f493104b56579d\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"d180a01b7326347a\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"8e61186d8fe15aa3\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"0204a5daa1a1e372\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"30cf495a9747ffe3\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"f6443f915ee61f93\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"7054837b8fa41836\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"2e627035486402d8\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"d11d3835c50b78fe\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"bcbe9ef2e687c807\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f8fa1c49df64587f\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"10ea1cc4733c5630\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"c538b1ce21f50051\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"35f3f59016fc954a\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"eb9d253b59ddc67e\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"38f0d21640cba19f\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"095c70a640b4d5e2\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"91e1b50ced4b31b2\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"6b297d901215374c\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"8ae1a5d90553275b\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"dcda74141190b18e\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"2905f37e9ee1d498\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"0321ab59befcf374\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"0f6b611b9c143ec8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"502a4b1e4863f708\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"79268a330420d577\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"5b406353431fd4ee\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"549349569259dcb3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"dca35d55b5cf3718\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"fac676c72cd807a4\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"b12ee4bad5792856\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"88f94b1e1053a1d5\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"bf580d529698273f\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"2fd56b99dc46d8ec\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"b72322eae6b98aee\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"270112eee64f4928\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"b04a206820740abc\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"c09005f860769b00\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"db98e19489aa8a63\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"eb49d3b29685ae4c\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"b4f4582e953e19d3\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"5102cf06a5dd86f9\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"5541d7a6f002cc99\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"457d385af938dded\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"431f4016614b5c94\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"ac1d1a7cac83d988\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"886571740300e5f1\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"0100115af48deef2\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"8cfc5b1b5c33a92e\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"72a8248f534312c2\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"ca9debd7b2aadeb9\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"b7170578784d6866\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"2f2a549a5c7c36c5\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"2484a83939eb49e9\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"79001b7e8f43fe14\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"d660087b78dd466e\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"fe1ab43f69ece6f6\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"62d1055f9fb8354b\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"8b4b58c33d0ec1ef\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"b77d77f5d0ec9e60\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"24ba9f9b7a1a068a\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"c40b68244112c711\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"694f5cd7bbf78848\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"dd7b93c269c91ac5\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"481353e813ffa04c\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"773f0fa82c0aae3f\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"89160b4e8b7349b2\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"de163ad9f47b6a9c\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"ae51f93e924dc07b\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"afd8900a3f73e275\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"bc81bbcd7792dc50\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"8b46c26de1716514\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"a0687a16d9f4fdc1\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"41b49ef01b8f8ee5\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"19d312f2ae10e7e0\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"aff37abe7c479f0e\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"7dea6d7cf5b7aec5\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"ced729111e45fe8d\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"62ba62a1b8018d7f\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"b37c17e1fcd56b04\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"43a30680431e5cfd\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"93eccc7e84c4685a\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"7d5661178bd86884\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"e248e2b564bf3273\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"26098306f5eb8fe7\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"bc56c6cf4a7a29b5\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"9c51726939e1de3e\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"9aa034426f60711e\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"b9d14f8b7a63641f\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"53e60715eb4311b3\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"cba6f1f60d6c9cde\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"24a6954ca58b7d37\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"b8493cdcc5bfbe1e\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"66094463b41fe181\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"8af04a90e5100dfe\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"3984fccf8194e9c6\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"ed65924f5595c123\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"373c965d4de54153\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"cbba73db07a6e841\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"7818336b6402bac5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"f85fd0bb10ed636d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"6416c4f74a3a0348\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"b1e59ac42721ec8e\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"14762bd54edb3663\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"1622fe8fcaa544a1\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"f3251634ef3c384d\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"72cc7378288ba1fd\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"83f3f49e9dd45a3d\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"4678cead5cc787ca\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"3461738ffbeb75dd\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"b70ade6c6ebe067f\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"0d138be34e53f6bc\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"843f3b45107bb723\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"28a3da4579962bac\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"60e5b50c904d771d\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"4ed13f7c9cb0f5c0\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"a57a788964abf9c8\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"aabb92b44f39568e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"ce88fa4d882ad6cb\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"46ddde69c55d29f4\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"d50bfe069d5dab98\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"affff467b12c99ab\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"7b65a024b8370691\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"82240fd9f615beeb\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"6bc59dcf3584d0af\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"6f7255059297168c\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"06e51c1759a87d17\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"ab485d71977282ee\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"6e95d43a9442dd3a\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"3b14e17d5191492a\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"d536ef504699bced\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"471bc874a7694378\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"e1b2798c3df0362e\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"a9c0d99e004d4742\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"3c661112e55ac421\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"94f7daeae7e43152\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"bcc0da5ed94067b1\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"8b1735b314aa1588\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"de769075add05ad5\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"dd217e244cc2e694\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"da6fa4edff74455c\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"513905601f64f83e\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"627a87e32da26408\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"cd174c187a5dc034\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"f89a42f3559d028c\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"9946265359d273aa\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"1c8d3be0ec818b66\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"e1c46b76865eb03a\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"e05578c3edc5d528\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"ab39bc1baf42893e\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"44491b0917a604ac\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b13224f3dd55c734\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"d4ff30dd60127a4b\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"2cfbe76ba71ba70b\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"1e058b7481b08ad6\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"08b00c705be12918\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"d001018d738e781f\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"8c3d7b50eaf59a82\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"78f06c89f8bdcedb\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"293ac481bb1dea86\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"6f0e6118aef3c653\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"02cdabfb724b3b5e\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"75826c575b76bcbf\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"ff1bb3aecd10f161\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"ae81a48492e35776\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"90076c6045af57b9\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"0ab474fc6f5a42be\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"9534d845f7549809\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"15eec807ccaaaac8\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"277df404ba443170\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"41b7938cc68df197\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"29c7ec8ddb934038\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"997c09de5999735e\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"3420ae4dc081d44c\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"0c08aac59e7340c3\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"b31a15b2e0621435\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"ac3f1b6cb2a3567d\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"eeb28dbfd07fba85\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"4a1274480e14dd94\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"67e6605254f3c9c4\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"cace95dd4682fc97\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"57a353f8d3571825\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"50a41de55e68c871\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"abe88c37c784579c\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"c69da78192fa14f3\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"5a360f46f57c9782\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"6db1f3b5dd059433\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"8778c850688377e6\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"c3ad0022baf85efb\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"34f7759a901a96b7\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"71ec62b394479c7e\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"9b2ea1718a91e719\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"60e7d9072c9b3d9d\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"536bc31cc5146b7e\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"62dff27c8b0891a4\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"657d0b93f92f8ba8\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"8db989b5bfd00884\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"8fd613c6ee8001bd\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"8e17ef46dfdf994f\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"5f0d2b6d844668f1\",\"/knowledge-medium/src/plugins/geo/index.js\":\"46803f20c7c11d5a\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"b8f3c5165779a483\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"304766da4ce1be2a\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"6e7aafe939cbd22e\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"64c60f7eeace203e\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"04c0b1a7f847a469\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"c45ba26194dd5d02\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"fbc4e94236ba1fa8\",\"/knowledge-medium/src/plugins/geo/query.js\":\"57ed825b6abd0852\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"5945bfe81e696906\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"e7b35bd03005e67b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"02b3c68fbceec759\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"025d1243d8c62453\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"93a3a4381b9b9ea7\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"6e009c598b73e16d\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"d8bcf76c29165120\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"8b797b58a6a31ca8\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"304dc00bbf45d10b\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"b8666e4700fcf090\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"976642e4f9781f2c\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"3338693ccb379acc\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"89810c70fb0869c1\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"be4239004dd2708f\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"03d87eea29ed349c\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"e5e89c58f94bcd4d\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"3effe123f8f11660\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"76718a296329bd5e\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"df904b8277555a12\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"ca639042b3f0d461\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"781d3174aeeaf7ec\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"ea29f267e3723dbe\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"a47509d44c65ce1e\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"f1df7de07afe89e9\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"dafa73f718540f9a\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"41a93890f55e6fa1\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"b612199b314112f3\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"a995bbc6ac5663ff\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"5cc5e630169c46a8\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"a60f1dd5d22deead\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"2d0703b9aa319834\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"a9e4b789c1715bb4\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"02e68878cef2dd11\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"5cee49f62a4749ce\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"b4a601072e7618db\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"dd8a82f991c2d5b0\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"99d78b5f29fbf736\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"b2173264c84519df\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"1652e73c8d11cab2\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"1b26b0543b7e3226\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"9c5b62aacd8eeff6\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"d3b32798cfb71cc0\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"7ae677f424691212\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"c29d1694b2fb7154\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"83e7f3f85d89b5fe\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"ea8f1b2878f29a1a\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"fb56e92bb9ecd17f\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"82cd5bbdabd864a4\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"080a5bfb54797a99\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"6b6c3f6e90ba8e8e\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"7307cd08e1112743\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"1bc79ebe1ba507c5\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"01eab6c43174bb06\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"02f837f9b9c50a7b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"fcfca919f080c4ca\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"7c5bd1059c4e0a68\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"05f04fb7c680510f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"0b6beb2476a6210e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"7ae02665e42777ba\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"f789cdf636bc30e0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"9e1fe5f4b3a704c7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"4f717bb743537924\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"b919db3aa4c2bb84\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"20a8036260f1a343\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"ff9456a073d26cf9\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"2e8a72a134098799\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"89610217c0272c52\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"bb0daf67308d8507\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"e2d68257f186aee9\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"94297045327fafd0\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"cd3a352b6935246f\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"3a23e44d882835c1\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"29a8d713a1761caf\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"504e05dbf4beaeea\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"f6cb0a0cf21bbc18\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"c734553c1a9aded4\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"4046a8813551a65a\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"949117d01f1dc19b\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"f3160704b4fdd8fa\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"73654243e63fb1a4\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"bc753ad3a9be50d4\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"fc96be350a38cb33\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"3212553232478b8f\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"f9e4ee09eeca2dfd\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"a19ac363c10b2ad5\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"8378547c8ce843b1\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"a4dccdc1239acfd1\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"888ddb03047b021b\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"314fdcb7fdec0775\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"5475c21d2d3413f9\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"ca7cbd9e6ece7b74\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"792b1f9dd29062cd\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"5ed4a7ff8149668a\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"bff0b892bf0c2dfe\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"7c95179a272d4bf7\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"475fbed8c6fb90d4\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"e236e83d93f58193\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"dd1b9af3db30bb71\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"d00cdc0152c853c0\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"651d5bd00069c678\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"ac19a7f64f79243c\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"c1103e445a9d5440\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"112544cbe2a7ce2d\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"f3dd6dd90fa38447\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"b976d2265c59a8c3\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"c02a9c8cf307dcc5\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"3b7b0978981fc78b\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"da1bf6b2c8f9bb25\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"79722a7dde360002\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"32a63094b2048806\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"ad69e43683e713e4\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"5000628139ab2758\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"fd8146a1cf2ccf4a\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"249ef0aeda4dd87c\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"cf2b62fda8889eeb\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"700d2044e8365675\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"402dbecab34b3b4f\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"2dc06bd948900dbc\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"ade7f2c5ac8b46eb\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"0accf176f085b1d3\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"2dce432bb19c26ce\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"e54b52c63ddaf3cf\",\"/knowledge-medium/src/plugins/recents/index.js\":\"424df376452a0e2e\",\"/knowledge-medium/src/plugins/recents/target.js\":\"73f1d262c96feacf\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"828ef55ed1eb79b3\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"8ed1d9efae7b45a0\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"ba09c1688420c81f\",\"/knowledge-medium/src/plugins/references/index.js\":\"48a65b059db6a2d9\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"614637a3485c59c3\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"0529b1b040ad99e8\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"9979fef443bca866\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"c6ff1aac36354119\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"85747bac3dfcd7e8\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"ae30620daf46a044\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"953192d8c04f8ff4\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"78ddbc2d5d668570\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2f9236dac66dec24\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"c5370b634df78cfd\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"151a0ce59061af9a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"5594f60a5dcb1cf6\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"4bb27fd71b18ec5f\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"8976cdea424714b9\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"484a0980837e938a\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"3e6d19e3ea7d28db\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"600937ec709adc39\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"35664ffa78c59490\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"dbec857b64a80979\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"033023a36dbf2224\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"bee84e3bb987a485\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"619533fe57fc36ec\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"7b685ea8d3fccf6e\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"2409e6ce44fbd30d\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"8ac5a39dd8c8db45\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"6d9eb85445999ee4\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"22e2134dfc3797f5\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"9baa3bc5fad7ccbe\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"61544e3c732c0d8a\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"dae5a02d30ac6f25\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"0384462c3445bfef\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"36e2bd82d6fdd292\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"767c74bd24d68421\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"bcf9f848adf6ed07\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"5fd3ff461e99c03d\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"cf6b40db0ee5c9ac\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"6033b05c936ef45a\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"4997bc76d39ef3dd\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"1ad299e11b1a43d3\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"f31204d23975b1cf\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"078aa2e6a96fa361\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"3f1b18a137f939e5\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"11dff47d31126ea7\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"ae8f4c9913f2de63\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"e10fbe2c98107d0c\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"b3ba677927038b73\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"3f6c2b86847dfe39\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"05962b9484324c8b\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"1b066eface8e8186\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"a1a1884247181385\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"41378067cd78fd89\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"cf4b8caa814ace57\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"da06171a3e3706ff\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"b0d069d002d9e1c1\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"58718ce653dda346\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"51b536519d7f8493\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"a413165890edb71d\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"159c61651c576f75\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"affadac605cabe63\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"9dae7390c1599147\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"0ec5b0d6533658d5\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"c968d907ee5fbbab\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"7517c107db7d00e0\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"7f35a3e4edb41e66\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"afd1d4369a457320\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"6f3801da8240f55c\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"eebd71e457727f5c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"ac49c1a8672cf30c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"b10fdff48fcaf846\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"d8230617d85f7491\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"f66529ab4277967c\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"3d5d03897cc74cd0\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"0d2145bf8157392c\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"26cc331506872219\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"693af1f71be65ef6\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"6f50ffc9dd26cdb6\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"7ab3fd356cb2432e\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"562961dceff45ca6\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"2ccdddf82bbb75c8\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"39f632c851ef3dca\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"befb062e6ea70a0f\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"65af812ccc090f20\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"f7a7dc643b027b3d\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"665ae88d32c51acc\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"208293d8c9943545\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"7ea3615f2f40dc06\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"ab7b57d0c1114b3b\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"ff7507b3e2b5f96c\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"1a3d8499e844dcbe\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"a1bb9ea80211c00c\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"249022ba827bb449\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"fdf021de6cfde9ae\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"a6ba2b85540c518f\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"f78893552ac3ab81\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"aa4090c7cfef077e\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"e50f8a37e73a7690\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"4275c9ace4bae4fd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"c46cf38e996cd578\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"3f7701db10f070f1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"8f49b10251b4afd6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"4e82527d91d01178\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"cd9af4f8c542f98b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"280612e194a24b7a\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"159f809c90fe0c51\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"82b0cdd32a11be35\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"05f834583790f759\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"bb2b06ab1bea1059\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"22a94bf45614f1a5\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"1d2a5800a4e264b7\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"f0b6cf869361c38d\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"9800f4a75d1daafd\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"6a26e8cca1358558\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"a557d1959220376e\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"0b03d74c59d6f3d5\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"13568b57e82a9ff4\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"d0379df8f3e0f32d\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"52c9e6e361a71d84\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"8be8f67ebbf5f603\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"65ea74b423b89a07\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"ac1782c9ae5f879f\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"875cbfc6a2fc3eb9\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"be4773835ce222f3\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"ba96840e62bf41be\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"c3b731e1c88a92ef\",\"/knowledge-medium/src/plugins/tables/index.js\":\"77d2d2c86014ad11\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"fad241c7ba469d46\",\"/knowledge-medium/src/plugins/tables/model.js\":\"6ba25b18389f0290\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"0aa3a96d02c6146d\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"311838a3fbed3ac5\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"55484adef8bacbaf\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"4d79fc3034971c82\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"7d4b626627326400\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"633c996b581013ab\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"68b41856b3148e50\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"4c679502acd49224\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"0e2b96862272c68f\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"d10f735b86c96d34\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"266ea05baf6df8b4\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"1e42cbd6c5881e38\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"7b76a77db7e3550d\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"61c9441d770b13c2\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"e54f7e9cdd90958f\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"b173ce72477603c2\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"e8c311c9b48b29e9\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"c834180109e95a86\",\"/knowledge-medium/src/plugins/todo/index.js\":\"b9132f22f5a1b59a\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"762ffbdf535e6e60\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"d26326175210f01b\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"15a8cfa66bb1560a\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"3b89640320256f10\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"ccba58ac0c0a90db\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"d4437921a00c5def\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"e2ce78eb97a0ee7f\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"b508f1a557527f18\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"e2147329d7c0b1a9\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"31404a85fd66d7a8\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"5f2fe99919bbe29c\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"88160455b9253d2c\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"ddd2c27c6adf926a\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"c2a99e51f834aa36\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"d15bd9004b2a86a0\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"30d9875a6eea4ea5\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"4ed7d0ef61699aeb\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"d04cf89050f78bd9\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"921eeade03f827ce\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"d765d738f2de5a8d\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"c678e1860839b776\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"4179f6840a8b5dbd\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"94ee29dd1c00ca98\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"3fbf8d33a1bc5af8\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"f1916f937f7a1f53\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"458d0d9ed6800d92\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"3a28de702c202a43\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"5fd943f5264159d3\",\"/knowledge-medium/src/registerServiceWorker.js\":\"0d85106a4756f8ef\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"06786e8e4d5fd6b9\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"5f61a3cad09afc5b\",\"/knowledge-medium/src/services/authStorage.js\":\"0e1a5f9c0ef9f683\",\"/knowledge-medium/src/services/powersync.js\":\"933b07c925ec6955\",\"/knowledge-medium/src/services/supabase.js\":\"f82358759a9f851a\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"f16c7359994017ce\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"57685f3738b80653\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"aa7a27b3c22cd445\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"7c10b79d27075f3e\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"2bafd16206e464d5\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"c928b124c8725741\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"be59c27f545cc810\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"c60aa0bf44034354\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"6420e1bd8699cad7\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"d8b4cfa5878f1cf7\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"41a53538ecbc2125\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"44e7965796564dfd\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"6c372042b749a555\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"024be3802c297596\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"0ebd964c537f3377\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"2871131a306c031e\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"e07d63ba7015c965\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"6df6095c5c6de0a4\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"b29cf89d9e754c56\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"fb3123422c34d9b5\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"eaae20bdfeb249c3\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"806f61e4856c8f98\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"3f67f9d43075aab2\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"d7ddbb2f0ff5bde6\",\"/knowledge-medium/src/shortcuts/types.js\":\"d4c647841d82c4b6\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"79faa386eb112b86\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"e974364e3cb6920d\",\"/knowledge-medium/src/shortcuts/utils.js\":\"fb9ab16839a63d49\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"22f46c8c17810399\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"4f12a077e1f857aa\",\"/knowledge-medium/src/sync/byteTransform.js\":\"bf44b364b756881f\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"70d0fadb4154328a\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"75c3d6899dab8197\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"6110bcdee681240a\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"f76475aba372b7e6\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"a7d2d0f54c647881\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"bb101009b60fd298\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"e8e8a034888a1397\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"b824bfa72447c609\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"d115c1528cc9eeb1\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"8931e6fc44db45df\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"c7daaa8a58c39ebe\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"9aebfe3d2f11acc9\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"d665059f4875abbb\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"34859d60ef1e51e9\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"a80623b7f0538aaf\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"9cab945de314a644\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"866076df4624a942\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"93b1d5e68a63cfdc\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"d316cf5ec97a8f09\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"9d526d3ad9691b69\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"df6171590e57c96e\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"0d5d03e30f0f378e\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"f2c253d01a3ab1b7\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"986901083b678bbd\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"9a23bb795080e085\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"fac59b925d1c8280\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"15592aec2b1371a3\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"04160967cd6ae33f\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"a074d687d94d8b97\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"c31a3b3b7d2a9f0a\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"144d55dc0fc56333\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"788313be3f65522a\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"1d7c82df5db3340e\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"f2ed1ced7b15b5b9\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"257aa6df41b314e2\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"cab50dc1fb9c5095\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"42745589a6e8a94b\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"2fdd5605b67e8c84\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"f6d39dec6bfec211\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"03fc8dc2e092da2a\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"d697b29c09dcdcd8\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"54edaef20e3088fa\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"2d2b4d23dc799c1e\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"ebf3dc9b47df875d\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"6bd8fec749ea4f3c\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"1716f5c387f20457\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"545931e7d7e3277b\",\"/knowledge-medium/src/sync/transform.js\":\"72d534f5fbed5a6f\",\"/knowledge-medium/src/themeBootDefaults.js\":\"bfc14ad55d11c44e\",\"/knowledge-medium/src/types.js\":\"b8501f28edf8da3b\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"30e978679e076767\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"be33ece0d53530f3\",\"/knowledge-medium/src/utils/array.js\":\"e94f7de03658062f\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"f403acc16d773fa4\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"37f356733610bf26\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"e71ed0c49627d7b1\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"1f66389c0dd0567d\",\"/knowledge-medium/src/utils/callbackSet.js\":\"2f89e8e010186240\",\"/knowledge-medium/src/utils/clientId.js\":\"0acb59392a3943ff\",\"/knowledge-medium/src/utils/codemirror.js\":\"de8ef4cb41b3d638\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"80f0399f7a5ddf99\",\"/knowledge-medium/src/utils/copy.js\":\"0e7a68838c9b20ce\",\"/knowledge-medium/src/utils/dailyPage.js\":\"db4a7253cdace121\",\"/knowledge-medium/src/utils/dbForensics.js\":\"a23256c5c8006919\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"6366982ab545c4e7\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"93a5b403847855f4\",\"/knowledge-medium/src/utils/dialogs.js\":\"2aa1bbcb4581e20a\",\"/knowledge-medium/src/utils/dom.js\":\"d0dcbabdd6678601\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"ad98eb82785a3bd4\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"fe7dc3591a5c0bff\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"4627976ac94b4633\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"d755356744aca252\",\"/knowledge-medium/src/utils/flipSlide.js\":\"99a0243bd1928b34\",\"/knowledge-medium/src/utils/fnv1a.js\":\"6ac3be6bbd55e0cd\",\"/knowledge-medium/src/utils/formatBytes.js\":\"d840a0031502a08f\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"92e4a52ecda9c98c\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"7ad391e468d2c9f1\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"c019706308e1f85a\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"ecf45cf0e44877a4\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"1832575d2d74b81d\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"012b3b056bdb6ad7\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"f444b1de509044a5\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"67452d1fc3d00dd1\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"d20b70c93fe5e36d\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"be952f0c448559ce\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"04dc48b0dbeef54d\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"e189400a658313e7\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"63522918ba3a85b0\",\"/knowledge-medium/src/utils/markdownParser.js\":\"496e69ea45b27a74\",\"/knowledge-medium/src/utils/memoize.js\":\"ba07b9bd55ef1140\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"df1743395d31476d\",\"/knowledge-medium/src/utils/nameList.js\":\"475b19a31393d1be\",\"/knowledge-medium/src/utils/navigation.js\":\"63626f67448c4b6f\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"7655730dde11ed75\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"842d5fcabc548297\",\"/knowledge-medium/src/utils/panelClearance.js\":\"5ed962f58c374b8f\",\"/knowledge-medium/src/utils/panelHistory.js\":\"e92aca78a4fe4d8f\",\"/knowledge-medium/src/utils/panelLanes.js\":\"b069de67a1a03ded\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"f46f019852cde5b4\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"64d4ff70ade1434a\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"ec6c8cb572d0ab66\",\"/knowledge-medium/src/utils/platform.js\":\"caf9491456f3a33f\",\"/knowledge-medium/src/utils/pluralize.js\":\"de78efd4eaaf3d42\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"d3b00f827ced02d5\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"ef92ab12ac81068f\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"92ecd6a762b75a2b\",\"/knowledge-medium/src/utils/react.js\":\"41b2a95da033417c\",\"/knowledge-medium/src/utils/relativeDate.js\":\"03566ef35d6205c9\",\"/knowledge-medium/src/utils/relativeTime.js\":\"f109d9192d141f06\",\"/knowledge-medium/src/utils/renderScope.js\":\"a2afaaa5da9bf22f\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"5088848bc1b89e78\",\"/knowledge-medium/src/utils/routing.js\":\"f169ef95977b9ab9\",\"/knowledge-medium/src/utils/safeMode.js\":\"00a72e3d1069bd0c\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"64c75f796fc91dfe\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"5912de9741f433d5\",\"/knowledge-medium/src/utils/selection.js\":\"1fbaf412f028e55a\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"ab3de6dc11daa8ba\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"0bc349e7338daa4f\",\"/knowledge-medium/src/utils/state.js\":\"30d4255cc44e00b6\",\"/knowledge-medium/src/utils/string.js\":\"e2c828360413b9c9\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"35aeddaf16faae4b\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"3a99ce4b3f027cc4\",\"/knowledge-medium/src/utils/toast.js\":\"7c3e24d69fed0a76\",\"/knowledge-medium/src/utils/toggleStore.js\":\"b38df2428b5e7ba4\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"ee905ffbd7de8679\",\"/knowledge-medium/src/utils/userActivity.js\":\"ef5fed40d0d28c7d\",\"/knowledge-medium/src/utils/viewTransition.js\":\"f8372f3f2c6533e3\",\"/knowledge-medium/src/utils/viewport.js\":\"a9d29ec2c1298d7a\",\"/knowledge-medium/src/utils/webLock.js\":\"7bb84da48431debb\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"b67acc8017288985\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"1b3c97c210e4b28b\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"1bf81bfdb0a27646\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"b7528f11bf664238\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"bf2f80d9c567ab2b\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"762068b92bd1840c\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"c48fa2bb995de2ae\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"4ce97ce48c881f29\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"f647af00e2fc17b9\",\"/knowledge-medium/src/vendor/react-dom.js\":\"fad09eb113b3dd1a\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"2286ab894944c3f7\",\"/knowledge-medium/src/vendor/react.js\":\"6598127de326ae3c\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "76b5277c71c8-3bc6f538",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"65dd9f7f8b424dc9\",\"/knowledge-medium/index.html\":\"65dd9f7f8b424dc9\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CkqB8ftQ.js\":\"ffc00a6498a68dea\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"b2cda9a459fc4513\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Bx2B7i9H.js\":\"551b3f973fba3ac7\",\"/knowledge-medium/chunks/FacadeVFS-khCGFCFK.js\":\"34c7e421c1628c9d\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BnSv-bXt.js\":\"9e884dff04f7f41a\",\"/knowledge-medium/chunks/MemoryVFS-Lj-IdeiS.js\":\"994f516b1f30134e\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-NV1hkudP.js\":\"69920898e3cad2ab\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-5QnUsmhq.js\":\"3ecc1207338ae9a8\",\"/knowledge-medium/chunks/Preview-D72U5-kF.js\":\"82b635d0c113f4f8\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-Bre-fNhp.js\":\"bc09675f9f515c5a\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BAApxvV4.js\":\"a8b9f327667751e3\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BTSIcmVx.js\":\"880fc0ecf0795944\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-Cplwk2ym.js\":\"ef653ade19b81fb1\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-B0GzicUd.js\":\"4aebe03499e69457\",\"/knowledge-medium/chunks/react-BDHLtKkL.js\":\"751af6e2c34c8ff3\",\"/knowledge-medium/chunks/react-Burr_lpx.js\":\"9079f4ad0f610394\",\"/knowledge-medium/chunks/react-CAS-bT9u.js\":\"5b95b86ef145d218\",\"/knowledge-medium/chunks/react-CsSx15Nm.js\":\"5916f7ac8c70dfd3\",\"/knowledge-medium/chunks/react-LDsCL7oR.js\":\"7d0f6e27690741ca\",\"/knowledge-medium/chunks/react-YyakH0QK.js\":\"33f07d120de73543\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CzBGrT4H.js\":\"33d5c4d5b86bde7e\",\"/knowledge-medium/chunks/react-dom-server.browser.production-4TX54GQK.js\":\"be625f100a5d1642\",\"/knowledge-medium/chunks/react-dom-server.edge.production-Dn_6gAyP.js\":\"5bcaca967fe2a6c7\",\"/knowledge-medium/chunks/react-ncBY-Shn.js\":\"42ebef3e6d5a204b\",\"/knowledge-medium/chunks/server.browser-BHdYlAMe.js\":\"59cd5f8071c23e3d\",\"/knowledge-medium/chunks/textarea-C6LQuV1S.js\":\"91eb13f521d26d56\",\"/knowledge-medium/chunks/ui-CBP7LLrX.js\":\"233848e78a95ebb9\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"91707a35a5fbced8\",\"/knowledge-medium/src/appUpdate.js\":\"d965edfee4539d93\",\"/knowledge-medium/src/appVersion.js\":\"41b4aba70350dba9\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"6ac326eb0476cfac\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"f121c9f94edfb54f\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"938a6ffdc8eef6bb\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"5949f211c88943e1\",\"/knowledge-medium/src/components/BlockComponent.js\":\"2df484bafaf1e6ed\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"da4f1a628ea229bc\",\"/knowledge-medium/src/components/BlockEditor.js\":\"921b6568f6be49c9\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"17936d4da708fd50\",\"/knowledge-medium/src/components/BlockProperties.js\":\"1110ae7ee82cf567\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"d2ec339239d13ac9\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"85160026228f9bcb\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"b39bc9b0e032e81f\",\"/knowledge-medium/src/components/DividerHandle.js\":\"8561459309c48b06\",\"/knowledge-medium/src/components/DraftEditor.js\":\"ceaa36caaf159e08\",\"/knowledge-medium/src/components/GutterPill.js\":\"9f6cb73b135e704d\",\"/knowledge-medium/src/components/Header.js\":\"0124af71b9de17fa\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"1ec286d3f36d2485\",\"/knowledge-medium/src/components/Login.js\":\"423158b2db784207\",\"/knowledge-medium/src/components/SourceReview.js\":\"1b775ce65d808b02\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"f3ba2cc373ba14bf\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"18707a442cf18954\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"27c67209f0a0d381\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"85c85bd69628955e\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"20f73f23d5862d45\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"612ad2256ab49e79\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"f89e87a883d7fb7d\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"bce3698114a6f4f4\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"9bd4cdae84568829\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"10c3b03cb77f52d7\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"5ec57cdf4e53ee4e\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"280c9ef5e20159c4\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"1bc34ff9d8c5af5e\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"3e8f5da744f8e1db\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"2476b5463f49a67e\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"b567b76cf91ef544\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"9ebea2671681b08d\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"d90824531faf7434\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"f027e3c4a2c91684\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"10962efe776ca824\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"fb07b52cd961beea\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"5cbd9751c46f7055\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"4fa86616d8e29746\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"ea97b9871517a103\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"273f4e44bb77d5a9\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"db10a0e0a78f5ad9\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"163a984ab30309b6\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"b047b47f0a271ed5\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"c9033de7faebec46\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"bf251bde70997f1a\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"e22350668040989a\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"09ded1fe6d89cee3\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"4e0124fb7cec7fa3\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"e8e84da8f16be163\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"20dfb55b8fa6e8dd\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"e92452518953b7bf\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"c27f48359ff985d8\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"1e364546e855ce9e\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"5c9cad5a661c787d\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"093e18653d0a8978\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"a6501db743d468d4\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"3b405450c2a2a29e\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"4464af2040b4d614\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"c31c5f6aae269f05\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"470445dad76b6f5c\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"a14de2c90d14fbb7\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"13d0fccd30baf403\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"96ef741109a7f78f\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"e09da295ad04e986\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"25edc995c9fe47ac\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"02253c081c688208\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"7b18ece20654337e\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"1c5073afe1da66b6\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"86ad0aa98844e143\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"f0fdca9454252f08\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"c0eb67029a601eb0\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"a8ec6004de28cf5f\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"560f1bb7c2fa3719\",\"/knowledge-medium/src/components/ui/button.js\":\"69a2e048016e4b2a\",\"/knowledge-medium/src/components/ui/card.js\":\"a8ef8a06c6f8b081\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"98315a6907a7ab63\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"2510294a54846a5a\",\"/knowledge-medium/src/components/ui/command.js\":\"3e4f8487a9be5b79\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"448d1d11b65a78ec\",\"/knowledge-medium/src/components/ui/dialog.js\":\"f0d211f2c1a95517\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"9fe6e9a8213e140d\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"a3163d192fb945f7\",\"/knowledge-medium/src/components/ui/index.js\":\"f25cdc941901f815\",\"/knowledge-medium/src/components/ui/input.js\":\"0e8e8218859d4a7f\",\"/knowledge-medium/src/components/ui/kbd.js\":\"10005a21cb1118f7\",\"/knowledge-medium/src/components/ui/label.js\":\"fa59057e6c0e6ccb\",\"/knowledge-medium/src/components/ui/textarea.js\":\"642a92a6fa70f3f3\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"91c64beb18aa3644\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"cf37dc2d9f615138\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"d4ae7db3759b41da\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"b9b916e4c0a3a7e9\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"bd3e5dc8580be023\",\"/knowledge-medium/src/components/util/error.js\":\"898e1dd613c750a7\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"11d7e294016fb312\",\"/knowledge-medium/src/components/util/suspense.js\":\"02b0e34dec038093\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"79dbb47515ffc9d1\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"95359fea252fb0ac\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"8fa3583306f39726\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"e859f3985795a6bc\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"84358544ac84cf49\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"787bc4fc67f05c69\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"7a898dc574e8dbcd\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"71aea15e9d2f048c\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"661efec30846a05d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"23f78c382ef1c497\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"aa7ab5efa4e4e147\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"a108ee5689eed03e\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"45d6d75b9f977bd4\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"eb40b751a5a37f01\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"bdf856208bf8d0dd\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"1986f9283a32e7a3\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"cb83d3b5df88739d\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"84b3f4ae40700f53\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"c381b9cda35f9276\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"6d7c0e7b3e941d4f\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"a6e9244bd274611e\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"6d4e7ff9efc98c6e\",\"/knowledge-medium/src/context/block.js\":\"c03a41271dc5c3a5\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"859d5d72d0989688\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"69170739db694372\",\"/knowledge-medium/src/context/repo.js\":\"e25d5bed6e755ff8\",\"/knowledge-medium/src/data/aliasClaim.js\":\"7b82c3c5c65bfb7c\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"73564a1809e4c76c\",\"/knowledge-medium/src/data/api/blockData.js\":\"9afd8ae3a3e810e1\",\"/knowledge-medium/src/data/api/blockType.js\":\"ef15d0a827f9602a\",\"/knowledge-medium/src/data/api/changeScope.js\":\"b21c0d67950f819e\",\"/knowledge-medium/src/data/api/codecs.js\":\"d10913c5b16030c3\",\"/knowledge-medium/src/data/api/derivedData.js\":\"53637ffb1dac35f9\",\"/knowledge-medium/src/data/api/errors.js\":\"1ca8bf5047c2871e\",\"/knowledge-medium/src/data/api/events.js\":\"30aceedba664c3e8\",\"/knowledge-medium/src/data/api/handle.js\":\"c07b95385ba4c1ae\",\"/knowledge-medium/src/data/api/index.js\":\"d9217b7d7a45ab20\",\"/knowledge-medium/src/data/api/mutator.js\":\"6406f234e1fcd222\",\"/knowledge-medium/src/data/api/processor.js\":\"96e0b5a7f9321885\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"28ded5d115100e2b\",\"/knowledge-medium/src/data/api/query.js\":\"4fdf69efb8b2d748\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"5641e5b9c7256dc2\",\"/knowledge-medium/src/data/api/schema.js\":\"c07b95385ba4c1ae\",\"/knowledge-medium/src/data/api/tx.js\":\"c07b95385ba4c1ae\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"09d69ac8a6c5979d\",\"/knowledge-medium/src/data/api/user.js\":\"506310c3527ba844\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"5f92d78fbe439b53\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"9db9711a9063db61\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"5de4435df75c1d18\",\"/knowledge-medium/src/data/block.js\":\"9eda166caae18eb7\",\"/knowledge-medium/src/data/blockCache.js\":\"b9a896b55abd0e39\",\"/knowledge-medium/src/data/blockId.js\":\"f12474fcfdd1c95d\",\"/knowledge-medium/src/data/blockLiveness.js\":\"774662e35b4e0eb3\",\"/knowledge-medium/src/data/blockMerge.js\":\"329c30e62b70e09a\",\"/knowledge-medium/src/data/blockSchema.js\":\"7e8ecf02f09a3048\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"abeb2be1d3da33b0\",\"/knowledge-medium/src/data/blockTypes.js\":\"97dc287dd75b1d57\",\"/knowledge-medium/src/data/childrenView.js\":\"f1ef3469cbc471c1\",\"/knowledge-medium/src/data/clientContext.js\":\"5183f6ec5141327b\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"32e82c2ef06daaa4\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"132dad2d6c2567d5\",\"/knowledge-medium/src/data/derivedIds.js\":\"9ec8828673abfc72\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"bf8c4e08f36f61f6\",\"/knowledge-medium/src/data/facetBridge.js\":\"4e72213f7fc9932d\",\"/knowledge-medium/src/data/facets.js\":\"b612c56ba998d750\",\"/knowledge-medium/src/data/globalState.js\":\"b95727500f0301ec\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"4107d69e6f905db6\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"e93660ff5cb7b20c\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"1e2bdc585d7418df\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"9aeb10c398d208ab\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"3e0d108ba22d56ea\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"8ca5c77f4f777726\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"58fa965793d888f2\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"acc1984488383286\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"3a58d02bf3dc68e0\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"f08b8acbc0974270\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"c9040595311f631c\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"ee90b3ce617de08e\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"db1423bfa7594542\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"e274fc847e1a2325\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"576829faceba61ee\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"a84fecd4910de0a2\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"96c119e1b4672e40\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"fa12447cfb5e3180\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"aa30c153c0d4582b\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"620a00ff7dd0cd71\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"b038d8d7a463caea\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"cc8fdbfa8675c0f8\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"3540b5411cb3ad7b\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"7e20b65287a5ed30\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"3ff2cefb71a3e66f\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"cd0a92a1bed1d8e7\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"eae45da36eb4e0cd\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"0d35c3d116c2ab89\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"10daa9e9648b7e08\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"6aef261776f4e9a7\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"eb281cac33a3f836\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"f26061ed5c55cc5c\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"a3bfb6e17a0b0e46\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"5173179054669eb1\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"765377e1579030f7\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"1c04b564ca7cf099\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"c206e442a5f2a93c\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"2fac1312fae1d5fe\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"2acb06fc09111f1b\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"3167a87f79679783\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"14707c6f42d52d27\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"30612b5c2b6dd6fb\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"3eccded2120c32d7\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"b5c9e849236d95d4\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"de68173914d40a0f\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"8c9e650a5f509cb8\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"fa51f4ac8a2293b6\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"5e10977d28198552\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"f665d76d7011a9b8\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"ed0292e7f2732786\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"0a92ee61bf404294\",\"/knowledge-medium/src/data/invalidation.js\":\"395a6f15ea48d514\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"d2c2bba8ba217b42\",\"/knowledge-medium/src/data/kernelPage.js\":\"b60171baa04df3b0\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"2e49dc333c40e1ea\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"e05deed564a481e8\",\"/knowledge-medium/src/data/localDbStorage.js\":\"a4492120f91f25c9\",\"/knowledge-medium/src/data/localDbVfs.js\":\"dc9c5ef0ca76aced\",\"/knowledge-medium/src/data/localSchema.js\":\"d0cc96f3bb939d46\",\"/knowledge-medium/src/data/maintenance.js\":\"40b630931c227950\",\"/knowledge-medium/src/data/mergeProperties.js\":\"67df81b5ecbf64b1\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"1d8fb0ed5e8fdda2\",\"/knowledge-medium/src/data/migrationsPage.js\":\"5890ef0e6c236d99\",\"/knowledge-medium/src/data/mutators.js\":\"020c633a70f59349\",\"/knowledge-medium/src/data/orderKey.js\":\"ed58db97c05316dc\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"3c2c153ac4b8412b\",\"/knowledge-medium/src/data/outlineSurface.js\":\"cc09e086fba547c3\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"b152d965512448cb\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"cbf17a364b3a9cca\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"feb712a260864a8e\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"728deab4796806b7\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"7da72ee9153a053c\",\"/knowledge-medium/src/data/properties.js\":\"12decc3c9684500e\",\"/knowledge-medium/src/data/propertiesPage.js\":\"326865db8a01958d\",\"/knowledge-medium/src/data/propertyChildren.js\":\"3a70c193e2a726b4\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"ba0e5bab6aef5cb3\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"3c61f86e2899b9b0\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"e33c8be3b9984c84\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"f8d8a4d319715f6d\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"02da47591e7eb765\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"7c975de85d9c9eb7\",\"/knowledge-medium/src/data/propertySeeds.js\":\"fb7a6adb85a8bf64\",\"/knowledge-medium/src/data/recentsPage.js\":\"ce84a5685410deca\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"68d212d480b09ae4\",\"/knowledge-medium/src/data/referenceBlock.js\":\"a85f21d802f123c7\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"a891ff69fc1b1f55\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"f0556043037f36be\",\"/knowledge-medium/src/data/repo.js\":\"532bc6c721d4f0ed\",\"/knowledge-medium/src/data/repoProvider.js\":\"301a2055fbde62a5\",\"/knowledge-medium/src/data/rowProperty.js\":\"de923d4910c13294\",\"/knowledge-medium/src/data/searchFilter.js\":\"d3028d5ba48da948\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"a5372b5d175bc9dc\",\"/knowledge-medium/src/data/stateBlocks.js\":\"75ac1a560f6db4d1\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"486b4819cbb80621\",\"/knowledge-medium/src/data/structuralInsert.js\":\"efb4aafc51a06fa4\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"e15a624690d4059e\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"b7b12067adaab173\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"83305db9f3b62f2c\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"9fd0e984f8831c65\",\"/knowledge-medium/src/data/targets.js\":\"6d75cb336fdba360\",\"/knowledge-medium/src/data/typeColors.js\":\"406a87511843c76b\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"2b2b4bd67a2d3de4\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"d4b9c75e1e9d92c8\",\"/knowledge-medium/src/data/typeExtraction.js\":\"dba2ddbdc9f924d1\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"898ed69d5168ba57\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"4b3ee81c96dd96e0\",\"/knowledge-medium/src/data/typeSeeds.js\":\"afa7c9a99fd713cb\",\"/knowledge-medium/src/data/typeTagger.js\":\"bf484946fefe2805\",\"/knowledge-medium/src/data/typedRecords.js\":\"2c06b0163ccf4a56\",\"/knowledge-medium/src/data/typesPage.js\":\"259dbe91ac5533e2\",\"/knowledge-medium/src/data/userPrefs.js\":\"58e6cc868c16da7f\",\"/knowledge-medium/src/data/userSchemasService.js\":\"a64b3852d0b58551\",\"/knowledge-medium/src/data/userTypesService.js\":\"d53a32f41c132e51\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"65741f90a5588e77\",\"/knowledge-medium/src/data/visibleChildren.js\":\"59086b55e71fccb6\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"75303a29a1790c1a\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"27e01be2fcfc1988\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"f84c73c3ef32c8d1\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"cf3baa9dde4e5640\",\"/knowledge-medium/src/data/workspaces.js\":\"2be4bad98443db4a\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"46adf55f992faa2d\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"5a1c53b73563466c\",\"/knowledge-medium/src/editor/atTrigger.js\":\"056afede8d225ef3\",\"/knowledge-medium/src/editor/autocomplete.js\":\"d216dae008552ebd\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"356b921c0e75c48f\",\"/knowledge-medium/src/editor/contentFlush.js\":\"430bd3c5db85676f\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"b0ade8304e0d460a\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"f87272963fe375c8\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"e54364bc228cc027\",\"/knowledge-medium/src/editor/insertImage.js\":\"3819a410bedcf40d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"3e74d77031db4590\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"1185746a29518348\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"2d61300645f93b9c\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"40a2a7056b456626\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"014d8bd4a5f46e74\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"7b0901fd676bffd7\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"03dc0e8d9622f98f\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"b4d71298311f6455\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"12b24c43888a4ad5\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"d175f5a197147d55\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"709c3efe46f750e6\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"41bca3866d6c70a7\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"6c0fb423fa40a63e\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"ab5effa605218c5b\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"1c67d457b18aaa1a\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"767e562af1912bf5\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"225fdbc9b2a62b7b\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"6167104d063fede5\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"78691d28529830ba\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"389c8505df6218f8\",\"/knowledge-medium/src/extensions/core.js\":\"a5eec6a211bed67e\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"e40ecefdec971748\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"2b9c9f9ada3f187c\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"7cab5b6775ac4cf2\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"1baf99c98d946304\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"6ecfa5e27315fae1\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"a1d9cd000d3c7b95\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"156f25671f7dade8\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"2d0906533e34de32\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"6f1e48e18b0f209c\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"bd97d622da740ab2\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"fb8b01f5b3fb8899\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"c52189076baea4af\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"a8ad84bbee1e78c4\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"95987efecebe934a\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"63b8090d48d24bb2\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"e6e14c7c7ef1648f\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"b758f44ae7a35fab\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"4d2bbcfc4359c3fe\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"1c3dae8364ce3f29\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"a28d90224610de32\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"e94fbe57ace03979\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"31485076d739da4d\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"a80700c72b1018ea\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"0d841471ab668e60\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"098d23eb8feb7ad0\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"b0943b714fa07632\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"97c9fa623bf5d7f9\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"d4e823f9ce3dcf1b\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"e44fc3d62eca1ce7\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"7198c2112be13525\",\"/knowledge-medium/src/facets/facet.js\":\"cedca25231d3a2a4\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"226ad473bdda1c6d\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"a31beaa58be07bf3\",\"/knowledge-medium/src/facets/togglable.js\":\"3de4f8c79e63ea41\",\"/knowledge-medium/src/facets/variantFacet.js\":\"93eab6298f1ccf96\",\"/knowledge-medium/src/facets/verbFacet.js\":\"de83d24ce3fc97a2\",\"/knowledge-medium/src/hooks/block.js\":\"b51555a55df200f5\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"6a261a7181042551\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"98bce70776acbeaf\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"547b2220e53ee64d\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"cd47d73d30f4371c\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"df925ae887558753\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"116c4aaf4e15db9b\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"039d0f3a49a3b68a\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"64ccfa34957982d1\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"b9aed04680b3b4f1\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"225191df584f36af\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"a36fd78d2dff9bd3\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"86840899a1421a3e\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"dc016d10470d6d23\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"18c82cf153a358b6\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"e7afdcded7a9747b\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"4b1bb1ca8dc8f491\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"eb886b0ce878012c\",\"/knowledge-medium/src/lib/utils.js\":\"927984e5d83dd10f\",\"/knowledge-medium/src/main.js\":\"f8bcf39fa510eaa6\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"8a267c86b9498cba\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"deec3eceaeb7536b\",\"/knowledge-medium/src/markdown/context.js\":\"f8f9d6cf00826173\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"ae66add5a6ee189b\",\"/knowledge-medium/src/markdown/extensions.js\":\"56b7f00e017f7610\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"cfc943b60db922a6\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"ce631d7c7c962b54\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"b33d91f25ce8c153\",\"/knowledge-medium/src/minimal-editor.js\":\"42b7698a66fbf2df\",\"/knowledge-medium/src/paste/armedCut.js\":\"d5ac0ee370aa133d\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"7669dc943105c4d2\",\"/knowledge-medium/src/paste/clipboard.js\":\"e8b8f8c62cf61ff4\",\"/knowledge-medium/src/paste/decision.js\":\"49dfba01a0a0ae61\",\"/knowledge-medium/src/paste/operations.js\":\"b418cae0683d432c\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"46333d2d6d1b9fc4\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"5c1495d38a0ad8f1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"07b47dafedc1718b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"9a805f7ba1786163\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"67639a2df9a21d31\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"2f34a8c6d80d871c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"95ff8a11d8c91b25\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"49ca83397092c8fb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"9988e78548b4a297\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"32fd3f66d55f5fcb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"557a13a54fbc9fea\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"b0660a7195a20beb\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"cc0fbf31e45bef9b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"5dece61c9baad0fd\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"e893b93d193287b4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"d3c70f510d5ab40e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"0c3d5948aa3c6d36\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"36cbe06b484e27e7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"9d30a292a769f029\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"baf5bbd7e81b1b93\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"6e850be32772b830\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"1959382fa7b28164\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"e95dae32375adfdd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"9dfa61d6cc968182\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"6cd86b98ceb45ffe\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"8fe3abc608de4fbb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d37963a2924f5c74\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"158a33eee627c994\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"efb2125e6843ef78\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"cf31fce6fe294164\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"6e70ad539ba7ccd4\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"ab1ec8292f611d99\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"961ff259600ccb50\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"637559c9975ef0fa\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"518e791eebf7108c\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"594d90cead67f08b\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"8a978edd02a4e921\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"490a275a89786dcb\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d3b023b762501dec\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"40ad02580b0d3c29\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"90d8a0404427331d\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"e57df144c2106eb5\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"6b4193685eefd8dd\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"2e62941a10f2721a\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"f131e8d165e56d76\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"aedc54eff7e4bcb0\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"3125eb0fd0db9149\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"e5acaad00fc1cb1d\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"3413a3ddf0095cb2\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"aee74b9f12429f89\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"d3df13c5fa0e4ee6\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"ae2635a117d8e42b\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"3b35b9e91c18e268\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"c8bb04ed18899d3b\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"61aa9f7e52c7ac93\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"4673e9f09754ede1\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"17891fcc30e8a388\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"c7619d04b5f82193\",\"/knowledge-medium/src/plugins/alias/index.js\":\"4119a48526c69f80\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"9f5255ce70ac4795\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"a48872cacbd803d1\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"17702e53b41dcc38\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"0f1d68acb93580b2\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"556b56a9be39729b\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"20581debaf7b9ea8\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"8e8d111650238613\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"594aa4b1915b193c\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"1b139a5d8732011d\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"7ebbcdb6198ad222\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"9d23327796423d90\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"867c66acd704ce6e\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"5114daa7e57a6170\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"94aaa8b8353cb81f\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"595bc0a85866cc59\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"aacb800e74a60d16\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"6250e5c0fc4eacb1\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"5fb7942650a6671f\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"4cb952275a3396f7\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"4fd80b115ff0ffb8\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"3b474d6d47e7c56a\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"4c31142cc0efc7e6\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"21fd432509c4ea1b\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"eee2ea9a5f05b09f\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"0f8a872251d2f64a\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"0ee7173ff2f199ef\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"0ba05993dc1825ed\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"784bb11c39cba10e\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"48454b328a65f3e2\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"3a2e484f26e81de1\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"b110b26533d24257\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"fc03a06582a38680\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"c53d6c4762691e15\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"0a8e053108904871\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"d9297205fa4f6648\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"0422d0fcc018ea55\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"ac13806c6e62e1f1\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"d2e97b8ef6f25698\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"12639fa6e60d4a2f\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"777df2f1fcf08539\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"ce5cbc97b1eb9cbc\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"c30580ba2def8be8\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"bb74b0dcfb56d88b\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"074131bdb405ef82\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"60405838a06e7ea1\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"b3cbb8d423e0f608\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"e2505a3c8407d715\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"e078fe82557a2af5\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"27047511d76925fb\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"e966968878a46ee4\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"1a010af720975199\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"97c91cf2368aecf9\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"fa507866f350d193\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"995da1b5dad28d83\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"ef07f1edf5cee54a\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"ec794d3d7494599d\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"50febfe7f7b0a2a5\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"175359c1fd195845\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"e2b41548da20f4c4\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"573c852625771a13\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"9384083f1955d77d\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"a43d0498ba39507f\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"3ade37cdd7e8b034\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"00bde39f6ec7ecf5\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"01d70512bc551de9\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"f97c6a90f608d87c\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"f7214dcdffed2646\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"e659ea854d64a25e\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"f26df0bafef42af7\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"1a7df29eba5f3af6\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"f7d3a0f8f7e43c05\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"f368165548028df4\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"266b9b92eaced9ea\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"71425a9d76b3d465\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"6a147d45f7cac222\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"1f66e49cf75d62d1\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"a6e75762b058e716\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"9c4ad56e0a01c009\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"2251fad62203a6fd\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"bb95835b3a379aa3\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"7c7a0429739952c9\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"193dc6465790e962\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"eb13a75459ac1442\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"a968c657130ba84c\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"45b2c6bc418dc710\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"2f7b2d23c962943c\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"ef1902b8ead90a8d\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"a13cb2fd7683cfb6\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"9d0c501418297036\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"29188accc5bbf460\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"47011589da6c1350\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"680be77e97d33509\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"b0b4f8c9fb65e8dd\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"2b09f199e361e03a\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"f5563ba10d5f823a\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"152df4e5d08d281c\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"d141aed17f77c76e\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"0dad46f34af7f8ea\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"ea6ea5392678c12b\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"aa72c30c0ea94f6c\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"a1379d270bdfae56\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"875f3ba0f15ab397\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"007b5fbf3d92e8a0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"b0c3ae8878ba475b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"65d191ec77f67c3d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"85bfe101f3c01bd0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"38ec9468dee6808c\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"2f7150be2937e897\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"c639ba27b62ff337\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"5bd2f92362811351\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"1f1f8c911d1228c4\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"5f95d39682aa1d66\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"b879a3bb43f7b2bf\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"7945b32d98bae2d5\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"2969236a2709e0ca\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e92db7cc3370428d\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"1eaca8c165611ab1\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"a27c7b21f7bf2b67\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"b945970b75c99c52\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"b1a35629152b6b41\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"551cc6a33d7d17c9\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"fcd54c2dfc622875\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"0c49019b45b6eb9f\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"bf9c90b0508e236c\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"57dbc699a513514e\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"df96e28402fc9549\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"59b96bf9d339816c\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"000e61c6e388abaa\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"8b899c50b78c9f63\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"ca266140b461a74e\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"c5a749ee708914f1\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"8e6f140ddba18814\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"59c9913ab9ae9618\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"6edebbb25fa717a8\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"44c4575188a53a77\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"e2def17786fc1051\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"cbc2ba203e7ee4e2\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"8361226f9f8d73ed\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b8f94ded3dd7635c\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"d3a4e3b5a9154947\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"791062c3edcc6d12\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"77770d00e18138c9\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"26c57f3d7761d3ea\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"a3248c8330dea084\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"f5c639143ad3c6d4\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"4caa7b59e92cf0b7\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"7867d9da61b2a2a0\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"410a713b49da46ae\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"f8baf703fa89b1c1\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"c57b520746252902\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"896a44f3aa3e9964\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"b5e189b4ca3995b9\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"79df560ef733f4eb\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"39d06953467ffe4c\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"942ba926ec07b16a\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"2dfa105b39e6f2af\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"a4b3526b225f324d\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"8353d7cacad54a4c\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"33a3b12b9dea9461\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"4e645dcfd0922357\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"ee31fcb29bd90376\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"00d611917f80561c\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"be4bc3d4c5eb7cf7\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"8fe2b9efded953ec\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"26825bbd1baa414a\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"7a1c655d3eb1964d\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"0ee3357bb6f66d72\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"70d4627d991ecc1d\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"bd000d2ec37abae6\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"54feb7822731c3c7\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"9f96da496dd34964\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"5d1303302eb4282e\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"ac18b834e54290c5\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"34fe1ae7d03c9d62\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"5965d35c732ddf40\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"19c856bbd76561ea\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"c75cb66cce389aa9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"da9b94f407789eb9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"f5eca5b124160494\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"66dfe8c5d80669ba\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"11bf5f18cadf7fbe\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"5d20643dddbb277d\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"7c96a77e454b144b\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"17991bacdfb4c6a6\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"7ad5f285f89b7826\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"37a07ba59b7a97a1\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"3722b20bb603e87e\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"26be03d97999293e\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"335159a78cae70bc\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"f06c424ad5beb903\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"dcacee45b411b872\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"1fbeb6621aa7f9d4\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"5a79dbc71fe8927c\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"7fcd1d6ee1c5b406\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"2101065464c2b117\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"15b52412c9ad718f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"9398ebafd7253a77\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"9f10a1cd4520ed81\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"b4e9121a1a2016a2\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"3497f8e0c97cfdd5\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"33c896889db351d5\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"61b00da2899dcb90\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"56827e1fbc55f414\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"02b80eed21bdf245\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"ed33ac2b36cf2633\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"80f90f9e37e71088\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"c8a6a7b3a4eea884\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"6e3e890e5aef6e46\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"3b8e27364615d059\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"1d1a955b9a142e16\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"5e3fb77ea82160dc\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"505bb93bed5f95ac\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"be86b1b2707f888b\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"bda94e2346b5f590\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"ccc2d6e0cd7eade1\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"4ec40c9095b20f68\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"ac1198e7f6f46c9b\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"92d3de84e12e48bb\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"8cd99ea71bf3c347\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"26563cc5ab732e59\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"0a7b8fc6dd2c7d7c\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"07d0c0f20e998323\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"ed4fa4b8e3af0570\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"314bf00dde0db822\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"c0dfbb3f6b988ff3\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"e019884b36355a1c\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"a3425a5b8ac9c398\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"8607897e2da051b6\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"da70b275fae83def\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"e94d64f4c461e652\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"3c2e813d4d273f38\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"1d288a4147434349\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"795a725e79350041\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"b8c17f9414bc0d25\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"5622f19986beea32\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"fc7c49934f264ed1\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"ae98112eb3698e70\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"00a916aa27131dca\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"3ce508c6702d85e9\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"4c199b623b112bdd\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"4769d70bc1ba12f9\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"96bf20b3ef2e5936\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"96790833313f6260\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"eef606102b42bdad\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"6f8bf7c79fa9f290\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"664e44c69d38ef64\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"2ecd776242c81f59\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"c307c651e8e1b487\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"21033217bd82e5c1\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"66d8110201b5f5c0\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"478a5a2aba01f011\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"4547bc70d4df86cd\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"eb7a9bcd0c18a39e\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"4f0de6cce8cc67eb\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"4c7c21b106c9dbec\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"d962e03126bf86eb\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"af46c4d11116307d\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"f51742270b9275dd\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"b9844f3024106cf1\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"26cc4211681f3bb1\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"63d49ea444da7681\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"b1e1927c32922d62\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"d8e4a18a8ca74748\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"b13c61b1b95ea89c\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"cb2e2db6312f69c0\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"ac9d239db74f58f7\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"0e0d3fb028d1a2e0\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"2fba760b794e62d5\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"b6156fd84a4c6f8a\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"89ede1c6a891612a\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"8c07a6ac31299e9b\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"ae23ac3fb668622c\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"4ca34739bd2d22d1\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"940469641da1ad47\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"6721cfb0ee05f54e\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"9092df0552db1e08\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"fad1f7808cff0afc\",\"/knowledge-medium/src/plugins/geo/index.js\":\"1d497d8237ee2756\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"64001465f3aaf8ad\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"1d4cc74fa809a6fb\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"1b530bc27202164e\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"74f2ac72b75a5610\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"5b8e2988beabfe16\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"4c6975b51fea75c5\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"aac2dce6faaec441\",\"/knowledge-medium/src/plugins/geo/query.js\":\"45fbe6b3055bdddd\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"d6a385d80ef161d6\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5d0012360101bf87\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"eaa19699c2e9e732\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"44bf16f1eef7b72c\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"cf99f0840a232b3e\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"c0ac3746a6602441\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"87902b6500d96059\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"ce2238e6026e845f\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"c0732982eadaf2d9\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e3f1883c1841e8a6\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"2b39f0626b245ba3\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"8500c25a7da41956\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"553b3b456e763d24\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"47add3b9dc79cf5a\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"f1513ebf2b3e11ff\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"d3b253e848f61dd7\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"46fda9160094e207\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"7d851062c28e31c7\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"5c26407750375c89\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"36f4b7c693efb3e3\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"f0239bd2ce28cc7c\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"aee63552c6c2946b\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"8ce1f785fe91aa7d\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"5a0327c14c2caf82\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"e1326265d6c66aaa\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"12fd5f4409148a82\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"50b2e4dafb0f18d3\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"a91b65e66b602dd4\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"2aadc28a5c9e79d5\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"a6f9817bea6da66c\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"68bc756e478a1706\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"d6f1c78916dc9c79\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"47dcff53f7f622d7\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"cd6e8dd9762a4c99\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"1dd43d4d2a333ace\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"8d4857481346661f\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"0e754931498b7aec\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"3cbbe51bdcdf1ed8\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"263962edf46e79d8\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"a8c33680ac47b0ad\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"623e05034277ffed\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"42049e5f2031a43c\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"725034f032173aa5\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"7e0f21933e76a2f7\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"adb5161a885518a0\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"f6514b52e3380daf\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"02632054e4714620\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"a1ee790ef494c2a9\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"c0efe98b6f1c8272\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"c64c847512b6fba7\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"f60341213cd95b00\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"be0e152aceed1277\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"622b029836c6b7c7\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"69b9d16576b26022\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"df2e050e5439ef5e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"2ea3011f7d458455\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"bc20ff07cd877ea4\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"b36046eb5d3a938a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"b06750f86d76473d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"3bbdd5d9555f9fec\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"d73c23b12a478f0f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"e2404063b710ba36\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"159842dadeab5305\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"0f1a857d2970640a\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"fb65b685546ac018\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"b4bc1b7fe839e99e\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"dff050315b92d311\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"32b6f28f6d263eb3\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"790f7d02343e31ba\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"040be87a54e197ea\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"86b661da06d4d089\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"151fefde8de7f228\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"0ecae44d503eda57\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"b639f6cc262869f7\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"dce56037d6e23106\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"3da1b5a60e016352\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"07babe06c07b9367\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"72de65726cbc8a65\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"2e58bac268ea1326\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"16a54f0e997cd32d\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"2f01ff373bfaec3c\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"4a7071bd355335a0\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"51697104ce9a87a0\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"0e5156bc3ea9b306\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"ecb4fbff8b199623\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"03ca0d824dac3335\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"c24de1e4726377a1\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"79cae5f0625040b5\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"75e6081143ae696a\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"2e5c2a8f0ae368b7\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"4f6033564036e9f5\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"df3510c06111ef44\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"256e69a68a3960cc\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"6aac3a1120a31c93\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"9ff499ecdba62a5c\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"3162ab2ad735f26d\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"e4440230ab7f3d66\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"bfb01ae3e46d21c8\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"9f5e07f674c4b684\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"2362bb9bd6ee0729\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"783118a096e9d7f6\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"6b26e006e060f10d\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"dbb35a7ef5514f84\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"5fe6762e4f6ca9b3\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"b66665ded833b299\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"5ed8c74b4327ef0d\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"4ee883c2c86455e0\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"b8aa739521b8d480\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"3362553758852caa\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"089d29da10aa2a1e\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"7efe4538c5d36620\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"89f683bb4b644ec7\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"e9e82d102e8e7a29\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"9f24340858c3268a\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"19459c7c2c118fe7\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"5e15882c0b37b014\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"1459cb44f117bb22\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"33b1ce0fdb5e03a2\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"5131631f56be1a72\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"546a98646efefa47\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d0625a80094001f8\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"250399e89373e464\",\"/knowledge-medium/src/plugins/recents/index.js\":\"70571245d1d95114\",\"/knowledge-medium/src/plugins/recents/target.js\":\"c46017c29618846a\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"96745e487f30631f\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"0c43d865476f9d77\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"745bcee3e59a980d\",\"/knowledge-medium/src/plugins/references/index.js\":\"6e8162d3df35914f\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"9181659417a17d0e\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"6179f102cfb76984\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"5685649862f83710\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"f11bd2b433220f41\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"cf2bad35d7c8e448\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"c6ad021dd126b948\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"fd3fb3e5527c5669\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"19960fbd947e2da6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"37ff4a4a5885c8c8\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"1cf39f1ce9724fea\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e66b6bcc624c3955\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"c143d5cc49259958\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"89d62f14afc96f0f\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"24bf9bfb89e7952e\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"5192b4427c64ddee\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"fd459a72f7014f73\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"c94d7012b50dfc39\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"22e234d4a00c1aa3\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"15606e70643b4124\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"eaff25e92485476c\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"f0ae0b74113d5fd7\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d46baf6b20d72544\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"197797ae9f501b9c\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"e00bf975ac0e6410\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"27b251c38158b7d6\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"50ae28ff7a8a6df4\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"922df2f3050e7c13\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"48b30f35cb5fe920\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"4e9572ee3560480c\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"45b363c8ffda1827\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"9e9597288ea3f133\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"a0a6687ee1c58210\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"7ef546372e3c8f1f\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"12e0e86c28f18209\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"322029898363809e\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"a287277658ca4d19\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"be3bf4ae168b9a56\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"dd9f618850849378\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"25bbd14839dba9d8\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"624cc4fa5ecd2d70\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"d485bee51d33d841\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"8755e631f9bb08b8\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"5e9c2bc9ecb884dd\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"67f7ef901b218ff5\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"13a345a66ac6153c\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"2ca1fc205f9699f4\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"505b6e45298e954f\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"d541b792c459b984\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"9e86dc1ca25e802a\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"1e2969845c3a75d5\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"b9474d065ac44617\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"2cfb5b417e5dff90\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"231ff017b9e8ff52\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"439e7c2e21ce6fec\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"8be247f9570a370a\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"862df675b2646008\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"2b8313db073257f7\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"ee2e29d1e85a3741\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"dfc07241dfb5785e\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"30bac4106fa82ab3\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"fac637dfafbac1ca\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"ae6149a376a4054b\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"bdeb870c46fdca73\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"5ae6bb60f338d153\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"30ff62f3a8e8e562\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"2c2a3c8a47fc5429\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"b0187b68be0805e3\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"bfb6a1dbd424d6b6\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"86c38ddd101a83dc\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"6d9d3bf5e80c1a4c\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"408954fdb7351533\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"3a69de66ac0a2fa9\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"c29fe8b7d3825748\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"e986fedcaa394f02\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"cd3850a599339bb1\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"71fdbb46b3b4bde8\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"e8a4c4bcabc90e41\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"b5489195abc000f1\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"e22e53aaf201698b\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"8bd3c97ebd697ba4\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"6ecbb9be89bf185e\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"fefb2777628020b1\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"de0e0d7274498a95\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"62c0d0eccd910179\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"41814743953c6074\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"0c6e76e579a03bb7\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"68a9aa593b403b58\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"a3fc67852e4d4204\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"81d3538dda1bb94c\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"554d7cb03e7a8ce2\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"3b347d84f32588da\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"a3844bd79ba03bdd\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"da01b874875f47a6\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"5f0e68bfaf97b1ad\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"7bf309156f8ca05c\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"0eac9fd856be4c7d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"de29aef6549a4d9b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"64d1b409d4dd0d28\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"7b6373b4fcf20b8c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"98ec17fb9655309e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"940568322c2fd982\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"0e2fc4b8da0c897f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"033151102b6be2dc\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"6d3bcd4be8d19db9\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"8c2adb46a85f87fe\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"7e83ac7bdfdbdf10\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"f0fae1d45fbae812\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"80b4dbadd928e701\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"a4c4d6e53a48ab88\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"ac076d9b2f5fb2b6\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"2d5b07c084549047\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"20f31f73c6f800e2\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"975da86ea6f67acc\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"58531f29b9a93d9d\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"047d310cf738d4da\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"14bf1f99bf22ef80\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"887e4be217c0e9a1\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"4e5dea4b015ab9d7\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"4263e39e5aad9996\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"f4ef8a75641a75c9\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"ebabd541b91d595c\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"f41fd701ff105f25\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"1e3b4beac60d094e\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"e8214ae683002f89\",\"/knowledge-medium/src/plugins/tables/index.js\":\"205949d87ea652ea\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"ae0b9987d6bffd53\",\"/knowledge-medium/src/plugins/tables/model.js\":\"74ff7e60b9477f80\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"be450148d990d6fc\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"723c623ad2645416\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"6117d46d1832a72c\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"075d4891f30ad3dd\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"ce382fd11b15a68e\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"bd850d83561f4892\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"8dfa3c6cd9e022fb\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"d3986042be21ef52\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"fe8ccc62aa4bcf2c\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"054c23d043567639\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"b8470cad5ee95346\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"491472b2c9280804\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"6f1341246a9aa1d3\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"bcfb1722bcc8effa\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"3b0dc3719fcccd60\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"1f73ce0a7490336a\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"050d9d841244e94e\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"8ac1ebba7e57e0a2\",\"/knowledge-medium/src/plugins/todo/index.js\":\"d5a04b3e404decfe\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"af884e26ef28965c\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"e812174a60e1d3f2\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"b92a2cf3eac11eec\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"023e352f9e687f09\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"1d4969e497f34a92\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"198a1119d1cde413\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"dd38d549518ddd05\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"18ff3b7e00d9aa43\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"822744265c924d38\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"eb745f498eb5cf52\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"e782efe0e6860dba\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"65e295772ab1d1ff\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"199e44ecf77b99b2\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"17f17d46c6a5d75b\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"9362a87068c3e960\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"17f66fed4f42e02b\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"0a40392de0381d14\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"540c98b774434da9\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"1adc9beeb8e943f8\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"5af68fb745792a69\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"84e3468940966d6d\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"343f2cfefdf91d0e\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"d96b27d86cfb6513\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"9054a582bf2fde7b\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"8256ac2e0ad15197\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"5af21db6b04d2ef0\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"02ca7cbf692fd1b2\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"36b65f93e25562ad\",\"/knowledge-medium/src/registerServiceWorker.js\":\"075a0ef5acbcc6b7\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"46934162606fc48e\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"17b0719f0693ec2a\",\"/knowledge-medium/src/services/authStorage.js\":\"0d08a64d0c4846ec\",\"/knowledge-medium/src/services/powersync.js\":\"b11d4d13d596b939\",\"/knowledge-medium/src/services/supabase.js\":\"3376cbbc1be725b9\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"ce0e8a144bc02b93\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"ec3d03ceab2b8022\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"d97e74ebc9231078\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"3616ade18b4ab5d5\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"2f4f9d16f4b40b46\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"5056cbd1946f8a22\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"23a35f7bd68119e4\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"834b346b6b934671\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"234fdd802ab596b3\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"464d2c0227865dbf\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"a1270ab81ba330e6\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"99dc078da97a4b5c\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"638ea3b6668456eb\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"5785f81fa286d90e\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"69910a902b62fa6d\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"60493c330b6675c6\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"085799ffb74c3ac4\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"6e74b5763dadc293\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"4ac0427496c8a3bb\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"d15b8cccd404a896\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"abaa290905fe71db\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"1486f7b51f07fa1e\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"5ad0a37aa46fbb3c\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"b8ef559a9b544840\",\"/knowledge-medium/src/shortcuts/types.js\":\"fdd60656cbed4ba4\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"9682d70bf9509f6d\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"f32717f615619fd8\",\"/knowledge-medium/src/shortcuts/utils.js\":\"83f188776f389f60\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"e7d709d1c372995c\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"2c0aab6ef7152ca6\",\"/knowledge-medium/src/sync/byteTransform.js\":\"9d8fe6c1d32ec862\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"c3a48a885436e458\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"61553874d2b4fc0a\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"fdb929ffa3480524\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"02d63eef67b11f97\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"d060ee887547ea76\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"73e0d536392038d3\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"74fedeeffd220eb3\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"9e9b02e08833c5ad\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"d0730534910e45a8\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"c898bbe5e2a8b4ae\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"4b1b75259922f02a\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"1b8b02cbb816aec6\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"671764f061eec1e6\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b9d831000230c157\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"0c6d6b00aaefb3a2\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"42d9f7282015846d\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"3c59c82faf729ee8\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"f4cc1d5975e38c28\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"f335375ac006977c\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"5d95d5ce2b2e3a70\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"7ab79304a392ac19\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"a2538cdf02b2819a\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"82f4927da5384926\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"e0e173465dcda47d\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"2a88cc3a20c04df6\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"dd69dc49d60685e9\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"73a088b250b29358\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"030cad96bf12453a\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"0650d3eb3bb4276f\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"f1365ffe65f7a252\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"7155baf4ba623ca3\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"ed4f8496c718717a\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"2ff323b95ca6c8e1\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"0e48868f7407b500\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"f8b1e3be507d2029\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"bff482a1cec1e461\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"0f1191e4b36332bd\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"ca42f08df7b9edc0\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"c0869243b6230f40\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"75d523c7b60185e1\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"05f20046a1fa0de2\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"cf44a925d3302d1d\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"20b694e2f0493fd2\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"66b942b7854eaa39\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"ed38cfb5699f1369\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"188553a45c6268a1\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"c71827ef13d2a62c\",\"/knowledge-medium/src/sync/transform.js\":\"5fac1b1c21c4ed8a\",\"/knowledge-medium/src/themeBootDefaults.js\":\"d660bc7136f30b36\",\"/knowledge-medium/src/types.js\":\"5699f739f9db2fab\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"a90170b48d6a393b\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"82d93281206efd78\",\"/knowledge-medium/src/utils/array.js\":\"5fa4f2171576f88b\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"8683dc36af0e1f19\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"99597df3585a60f5\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"969da2fd3f5f1b4b\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"6ac3edc5bc11f597\",\"/knowledge-medium/src/utils/callbackSet.js\":\"c477ebc7b919b3f5\",\"/knowledge-medium/src/utils/clientId.js\":\"944f631787f567fc\",\"/knowledge-medium/src/utils/codemirror.js\":\"9ecf7d9467a3249c\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"246a621e9c6b2376\",\"/knowledge-medium/src/utils/copy.js\":\"ee985261f69017b2\",\"/knowledge-medium/src/utils/crc32.js\":\"50cf4b9bbdfe3fc8\",\"/knowledge-medium/src/utils/dailyPage.js\":\"e2bfb071568b0ff8\",\"/knowledge-medium/src/utils/dbForensics.js\":\"34319a22bc145c07\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"db6d4bbd46a3dccc\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"8f1aef0dc90862e8\",\"/knowledge-medium/src/utils/dialogs.js\":\"c8d7f923dd4658a5\",\"/knowledge-medium/src/utils/dom.js\":\"8485d57d7487866e\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"28549c02ab306d6b\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"c41c192238172b27\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"ca9cc5d0b9c367ef\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"7798c626ca970ab1\",\"/knowledge-medium/src/utils/flipSlide.js\":\"21d55e6fbbce46c3\",\"/knowledge-medium/src/utils/fnv1a.js\":\"98d13d2c7c48b562\",\"/knowledge-medium/src/utils/formatBytes.js\":\"53186555ecc43a7c\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"05234bd609a1c928\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"9a2c17006b8e17ff\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"07b08b46e73535a8\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"a3d549e88d77de0d\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"ab1515988877f5df\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"2b0a5855ecc358d0\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"3646f9215c2b43e6\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"9fd4631a854e7753\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"93861c377b5dbc4f\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"b4f4fad88cbf4560\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"0be2540726ffaadc\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"961ed1b3c5705c10\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"71c08b6dd5b43430\",\"/knowledge-medium/src/utils/markdownParser.js\":\"faa1c5a47b451320\",\"/knowledge-medium/src/utils/memoize.js\":\"6691d363ce9798fa\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"82a790b633367bb0\",\"/knowledge-medium/src/utils/nameList.js\":\"6201748b94b178eb\",\"/knowledge-medium/src/utils/navigation.js\":\"44f502162aaa3f67\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"8e4087bdccb21310\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"9e89af7c68aa97c6\",\"/knowledge-medium/src/utils/panelClearance.js\":\"ed1f59fe02f7973c\",\"/knowledge-medium/src/utils/panelHistory.js\":\"2d61c10b688799d8\",\"/knowledge-medium/src/utils/panelLanes.js\":\"3615454ec20e856b\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"054e74e0b39bef3c\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"ab59448c2bfdbe74\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"b5c97abaab94a132\",\"/knowledge-medium/src/utils/platform.js\":\"51e77d3643ddd425\",\"/knowledge-medium/src/utils/pluralize.js\":\"6561a7bdb8ec8e9a\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"8bc1ed5078794a7b\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"4a66177194a6328b\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"91d6119dd108f482\",\"/knowledge-medium/src/utils/react.js\":\"ceeecda9c69f7285\",\"/knowledge-medium/src/utils/relativeDate.js\":\"9188c13a963416f1\",\"/knowledge-medium/src/utils/relativeTime.js\":\"afb4e6900520a5a3\",\"/knowledge-medium/src/utils/renderScope.js\":\"b1edac00a647caee\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"04c1403e63299424\",\"/knowledge-medium/src/utils/routing.js\":\"85ddcf16b93d3d0e\",\"/knowledge-medium/src/utils/safeMode.js\":\"f4862c606f044d6b\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"a2885f758833cd59\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"3d2aab20bc3130ca\",\"/knowledge-medium/src/utils/selection.js\":\"e0cc863dfcb3d5e3\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"e8d2aa0c6fb36ef3\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"8162ca558667af53\",\"/knowledge-medium/src/utils/state.js\":\"1acb9903d5c21db8\",\"/knowledge-medium/src/utils/string.js\":\"f142faaf0015aa7b\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"8795e1b3c496fea9\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"448be39bb32ca2f6\",\"/knowledge-medium/src/utils/toast.js\":\"128a2a12ca4a305a\",\"/knowledge-medium/src/utils/toggleStore.js\":\"3abb40f2e0d9bb84\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"e12cb3a3bc55944b\",\"/knowledge-medium/src/utils/userActivity.js\":\"7ac8e8e098e107b5\",\"/knowledge-medium/src/utils/viewTransition.js\":\"50eca2875933595f\",\"/knowledge-medium/src/utils/viewport.js\":\"4a61b885f9a26f14\",\"/knowledge-medium/src/utils/webLock.js\":\"b370ea9927d93275\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"b95a9336ef0e46ed\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"cb2904a625232547\",\"/knowledge-medium/src/utils/zipArchive.js\":\"bc316f763a2f610b\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"8c2b56966dc601dc\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"f2183eef443fb206\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"0dfe1e2a942261be\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"8e907b689eb0d97e\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"b4e1334ff65e54ec\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"1ece75581123ec88\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"9b45ec14442b01fe\",\"/knowledge-medium/src/vendor/react-dom.js\":\"bf7ac0e08e4b4be5\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"3a847d77afa42928\",\"/knowledge-medium/src/vendor/react.js\":\"840eb88347154e0d\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

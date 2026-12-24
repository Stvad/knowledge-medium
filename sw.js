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
		buildId: "553a02795607-e0481589",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"542c758b426d145e\",\"/knowledge-medium/index.html\":\"542c758b426d145e\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-BWZ43pp1.js\":\"eb5ecf52988d21fd\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"9e256d4e4cecb4ff\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-B2uP_6oi.js\":\"c88f989ddd86d9d8\",\"/knowledge-medium/chunks/FacadeVFS-bTWE-b1G.js\":\"f56fa93ad1a5d726\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Bv5iu682.js\":\"a9e8e6715e9380f8\",\"/knowledge-medium/chunks/MemoryVFS-CEmNhV03.js\":\"8043f2a80f7adfcf\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Cewfrv52.js\":\"f09936c9f24ab760\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-x6mX7CIE.js\":\"c07aeaa6f725ddc0\",\"/knowledge-medium/chunks/Preview-D4Bh5HlV.js\":\"93cb6dd4bd3ae168\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DT67ja9u.js\":\"ef8c096905a5bdf8\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-DLpk7Ar0.js\":\"88cbdfa4c5ed6500\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-DCavwobX.js\":\"9cdf90a6116b1d97\",\"/knowledge-medium/chunks/freezeExtensionImports-Bn2HYNIc.js\":\"5312f55df1882411\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-7ryi4YO6.js\":\"7fb0fdf404aba287\",\"/knowledge-medium/chunks/react-Bz5aDEqe.js\":\"926175a3c989fc89\",\"/knowledge-medium/chunks/react-CnpMs7q0.js\":\"76e5314b6b8ba2cb\",\"/knowledge-medium/chunks/react-DCgxilnc.js\":\"0b57f3281315752b\",\"/knowledge-medium/chunks/react-JDC9cCbu.js\":\"81f5f84ef1145351\",\"/knowledge-medium/chunks/react-VBbFnA5t.js\":\"94d3e32ca3513cfc\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CSt3tVCz.js\":\"1d04eb0bdb24d777\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Bvh8p_Pj.js\":\"90b6846548578c8f\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DOT-GeW4.js\":\"3b64dcc25b27b84c\",\"/knowledge-medium/chunks/react-yOhLFRcc.js\":\"54beabc10f98b740\",\"/knowledge-medium/chunks/react-znBebrZP.js\":\"8aba9d0705d3e15b\",\"/knowledge-medium/chunks/server.browser-CaFN3OLY.js\":\"63284f51908c3e40\",\"/knowledge-medium/chunks/textarea-C_kNs_EE.js\":\"073486036b813a6e\",\"/knowledge-medium/chunks/ui-DRwashDz.js\":\"1692da9a2dc32f0b\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"3f14b028a0f19c15\",\"/knowledge-medium/src/appUpdate.js\":\"e2aa288115bea8b1\",\"/knowledge-medium/src/appVersion.js\":\"deb6ec31762056c7\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"a6c781a9a4d288b6\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"101a21ad4e25c481\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"af88e0a705f6d5f0\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"599ab4c307854c38\",\"/knowledge-medium/src/components/BlockComponent.js\":\"0df8a1b9736f1ec8\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"c56996920f06ecc7\",\"/knowledge-medium/src/components/BlockEditor.js\":\"00924932f3fea0cf\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"06ebca49ff87e390\",\"/knowledge-medium/src/components/BlockProperties.js\":\"b592d03fc829901f\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"893933e8873d321f\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"b40174f4df1bf0b8\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"b8ed95a2439a1492\",\"/knowledge-medium/src/components/DividerHandle.js\":\"6ca9907cf2563cce\",\"/knowledge-medium/src/components/DraftEditor.js\":\"37a23f84d829e3eb\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"a63dc1fbe48aaaa5\",\"/knowledge-medium/src/components/GutterPill.js\":\"11340d9f222acf01\",\"/knowledge-medium/src/components/Header.js\":\"73b78fbca7940d55\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"b6d6559603566d25\",\"/knowledge-medium/src/components/Login.js\":\"a2d12670690f4793\",\"/knowledge-medium/src/components/SourceReview.js\":\"eafd023a1210e8fe\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"22ddadd432daa3b7\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"49c058590272e2c6\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"99931e14f87109a9\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"7ac694aad9045aa9\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"e8f5f4fbcd15e244\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"58dfca74b5fa8e45\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"24700ae98a566dae\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"73ff1fbe895c95e0\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"c5a9306a3ef6c23f\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"40e27f3ee432840f\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"d713ea8deb31057d\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"6b7e0d2fc84dd106\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"55f5489059237c56\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"61c3b80eb5caa998\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"5cf7015825b53f7f\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"269cd5bb4cc70e32\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"bbfb936bc5ea79da\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"7b314101e24b70f8\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"ea5e84d2767d2d11\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"9066123d408a29c7\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"f04c36423795b1e7\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"c69e4bef151973bf\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"f3d524374409cdca\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"ab799399cf150236\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"7eef769cf5eed4e5\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"302b7df5de8cf518\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"b1bcbc48e9d22299\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"3cefd526b822662a\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"303e389a9a400b7e\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"e2d5a90d1f5aa48e\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"abfa4c414cd54fc1\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"9525cfb2227e3439\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"4704072b255f45b8\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"bf53e0fb9ab3499b\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"1c4ffaf44e75aedb\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"efd644c56ce08cd1\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"29daaba39a3256fb\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"3cc03d78885190be\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"ddc0c65f563cf1bf\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"77ecab95655ffcbc\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"b8610284d3e4fa75\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"40a1727bd3eb7fa2\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"637dc927e6a5a8b6\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"64966e7b8fb61d1d\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"cafd84ddc7520514\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"e0f98768400b1111\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"f29e0d3e231dd2e7\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"96cc9bd7cb22598f\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"07fcb60d255ea5ac\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"f05eb75fb980f850\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"eae62e3417b53754\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"d9ad339b99fae3f6\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"a55f52ef934a9554\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"fd7987b7e9cfcd42\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"5ecc265a01dca482\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"baed34021af426cb\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"fc570abfde653482\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"280aaae3c48e9b42\",\"/knowledge-medium/src/components/ui/button.js\":\"872431678b2844f0\",\"/knowledge-medium/src/components/ui/card.js\":\"475ff8d31044bdd3\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"bc8a3ee3b172081d\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"e3b7801988f16ebc\",\"/knowledge-medium/src/components/ui/command.js\":\"041d0ffd313aa029\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"16a620b2243d71bb\",\"/knowledge-medium/src/components/ui/dialog.js\":\"37aa22c60f95a719\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"c3cf0308e5ebbd2b\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"3880c926468878e1\",\"/knowledge-medium/src/components/ui/index.js\":\"89c59d53f0350341\",\"/knowledge-medium/src/components/ui/input.js\":\"5474ca5b30ed2ffd\",\"/knowledge-medium/src/components/ui/kbd.js\":\"02ad0267c1d0dccf\",\"/knowledge-medium/src/components/ui/label.js\":\"b1ec297a9b0aa100\",\"/knowledge-medium/src/components/ui/textarea.js\":\"a4663022a8cd237f\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"5b48932ea390510d\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"21fcc438c1968596\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"2e717c3071d4d1ef\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"d10fb85732a66b68\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"50a59d4af9594d55\",\"/knowledge-medium/src/components/util/error.js\":\"90b541ca41fa4a79\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"b14c9b62c4cb39d6\",\"/knowledge-medium/src/components/util/suspense.js\":\"fe538d15557731e8\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"12aaced5bf73e160\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"28f0737a5871f1be\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"cc2a0d5a89464e13\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"12cf069d6f937dad\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"5983687e323095ce\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"9ea49e86c6a19ee5\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"0c66ade9800ac137\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"a935e651d8e838c1\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"b60eea5a66320b2b\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"b6cf09897b0cdbf3\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"8dd9f78a1c8260f2\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"53d02aea78d5ee02\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"879fc0827079c8ea\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"e6598d02b62d83f9\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"9e479b21a239d9d2\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"a8424dc0aa09e7de\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"554bdda3f76bd807\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"be4e4648906d5c81\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"e9da4ea3f94a1079\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"93a8e62015c490c5\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"f80e2eb7356e5510\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"976793b4634d7f45\",\"/knowledge-medium/src/context/block.js\":\"cdead941c089a6b6\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"4919a18f621d543f\",\"/knowledge-medium/src/context/panelControls.js\":\"f15e78dc5cc36721\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"b4068c3e99e7c988\",\"/knowledge-medium/src/context/repo.js\":\"ab1c437e00d47647\",\"/knowledge-medium/src/data/aliasClaim.js\":\"6463996eb04ba0e9\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"4dd306c0fe4759cd\",\"/knowledge-medium/src/data/api/blockData.js\":\"81957b363ef3c6bb\",\"/knowledge-medium/src/data/api/blockType.js\":\"fca29da628c399ba\",\"/knowledge-medium/src/data/api/changeScope.js\":\"9e195c0751ef88f7\",\"/knowledge-medium/src/data/api/codecs.js\":\"008e1a2383646358\",\"/knowledge-medium/src/data/api/derivedData.js\":\"7cc3ebd511e2e57a\",\"/knowledge-medium/src/data/api/errors.js\":\"e3c631e6c480cdbd\",\"/knowledge-medium/src/data/api/events.js\":\"65770e9d3866a761\",\"/knowledge-medium/src/data/api/handle.js\":\"40e50de9a7b7eae5\",\"/knowledge-medium/src/data/api/index.js\":\"c465e7beed58c962\",\"/knowledge-medium/src/data/api/mutator.js\":\"e085164fdba237fd\",\"/knowledge-medium/src/data/api/processor.js\":\"8e3db86a4e2a7802\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"cdea41cd425d287c\",\"/knowledge-medium/src/data/api/query.js\":\"144e410bacf74eef\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"83a5507034f8e0a0\",\"/knowledge-medium/src/data/api/schema.js\":\"40e50de9a7b7eae5\",\"/knowledge-medium/src/data/api/tx.js\":\"40e50de9a7b7eae5\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"32543e9b7405c6c5\",\"/knowledge-medium/src/data/api/user.js\":\"983a89003cd4b06d\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"b0f9d09b7206d197\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"ea6fe22b6c7a70f7\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"e58c2e28ebb63e6f\",\"/knowledge-medium/src/data/block.js\":\"34667e2df52bd737\",\"/knowledge-medium/src/data/blockCache.js\":\"0499a2620909e45c\",\"/knowledge-medium/src/data/blockId.js\":\"961239b12b33ad31\",\"/knowledge-medium/src/data/blockLiveness.js\":\"518c9e340ae5a5a4\",\"/knowledge-medium/src/data/blockMerge.js\":\"08957d02bd012431\",\"/knowledge-medium/src/data/blockSchema.js\":\"0c0b7139ff51d7e7\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"707fe6c991a0e7ef\",\"/knowledge-medium/src/data/blockTypes.js\":\"45daf1de244e47b8\",\"/knowledge-medium/src/data/childrenView.js\":\"d39944bd26ffeb8b\",\"/knowledge-medium/src/data/clientContext.js\":\"d3367923debd3790\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"fc2893915565fec7\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"e5e046c53015e1c8\",\"/knowledge-medium/src/data/derivedIds.js\":\"867e056241196925\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"de35f8f60a44860f\",\"/knowledge-medium/src/data/facetBridge.js\":\"e6a0925feb81fcb7\",\"/knowledge-medium/src/data/facets.js\":\"abe8fe0d3b5f1a9e\",\"/knowledge-medium/src/data/globalState.js\":\"7fadf09ea7346522\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"efad0ed9e1d55841\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"0866c35fe0c1f02b\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"293fec63c0b3d27b\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"cfb8cdc9af8238f4\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"413dec78a4f01676\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"b67b6018a1301f2c\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"603e7b1e90c03e4f\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"fcea2354ea2b084b\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"d9220da003650566\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"15173d5cf57f0b82\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"4b69988d98fdc649\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"33b5ea3100e3f1ae\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"b119f3c737307977\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"50208b97289613b9\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"ba52465d30693d1d\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"29bb568c780ce247\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"7a955b3c95f4dad4\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"d3c7d30b2664e71e\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"2a5d8bdbebf2c310\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"c9ba628b3861a871\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"3428549c8a01a1d3\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"db6adadeee40d287\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"1a963e637ae19e0a\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"80e6954feb1df5bd\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"97a2900fb9f4ff59\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"fa5af41ebb83f583\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"564e6a6513236cd7\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"08ed94b8a99c2af1\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"6ba86bf3933f926f\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"4b5c5a2d42450e0f\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"4d3bc4bde7046622\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"13de6665e01b5bbd\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"db44e109e1f891b3\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"16314b4b55a525b0\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"47a8aaedd92cfddc\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"cbdc4ab40c4deecd\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"a1691ae8cc232219\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"cf78441b99508865\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"0b5706e8b3e0b99e\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"3d738f4e91727db8\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"bedc1c9ac9f3c50e\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"07e21a1cceb7c1a4\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"62f377cb43e0395e\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"227e9ac3e92f59ac\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"4c76e0f41614987a\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"3acba340c22f0645\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"627b4880edfe342d\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"267cf8ea0cfd662c\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"62dd5562966530b8\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"c0ac4949301374b0\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"5ebc483bee125fd6\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"36f71562fe5a4327\",\"/knowledge-medium/src/data/invalidation.js\":\"bc2691689bf3afe1\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"f8b907f8de4d944c\",\"/knowledge-medium/src/data/kernelPage.js\":\"d8a55c0954360f3f\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"092631e8a8735b62\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"b2ef2e6b5c4e1d94\",\"/knowledge-medium/src/data/localDbStorage.js\":\"fb629e3afa35b071\",\"/knowledge-medium/src/data/localDbVfs.js\":\"57dbead461be61c1\",\"/knowledge-medium/src/data/localSchema.js\":\"0abba2b39f7d178c\",\"/knowledge-medium/src/data/maintenance.js\":\"458fab66a40615a7\",\"/knowledge-medium/src/data/mergeProperties.js\":\"8845d18ed1c07772\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"be1b866f8e364ddd\",\"/knowledge-medium/src/data/migrationsPage.js\":\"c182e5d79ad43511\",\"/knowledge-medium/src/data/mutators.js\":\"40cd66de9ff65ada\",\"/knowledge-medium/src/data/openEditorState.js\":\"8e982f93c917fc10\",\"/knowledge-medium/src/data/orderKey.js\":\"856a46a6066638a0\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"26d2a25c655af5c9\",\"/knowledge-medium/src/data/outlineSurface.js\":\"b0ad9dd931d73bdc\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"b0535d1f3743b34c\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"74009a2e1a4c94bf\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"611f9629e5afd1e1\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"489ecb672e841539\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"ae19686fd02991a4\",\"/knowledge-medium/src/data/properties.js\":\"284cf88c1e8e5d7a\",\"/knowledge-medium/src/data/propertiesPage.js\":\"1506f44777e0db92\",\"/knowledge-medium/src/data/propertyChildren.js\":\"6c48a23c61742730\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"376d8ff1f56d9085\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"2c7b656f288022d0\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"c5f0a4376d72ccce\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"3770228ed18f016e\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"28d0797843153cb1\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"c20ee619254a6786\",\"/knowledge-medium/src/data/propertySeeds.js\":\"397d5ad8e20cb6ef\",\"/knowledge-medium/src/data/recentsPage.js\":\"1442535f13bc27e5\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"cfbf458405ab3510\",\"/knowledge-medium/src/data/referenceBlock.js\":\"7fa4fe2f56b78a83\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"155205c0c94430c3\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"fc6c5d7de672787f\",\"/knowledge-medium/src/data/repo.js\":\"6e50c76efce2aab8\",\"/knowledge-medium/src/data/repoProvider.js\":\"53e4bc53a780691e\",\"/knowledge-medium/src/data/rowProperty.js\":\"38895a06b888c3e9\",\"/knowledge-medium/src/data/searchFilter.js\":\"abfd96008488f00a\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"bd19fec414a4373b\",\"/knowledge-medium/src/data/stateBlocks.js\":\"247b1be45a478187\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"a7bef85505b14fe1\",\"/knowledge-medium/src/data/structuralInsert.js\":\"058f6097cdd4be37\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"4e7c576687305c30\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"db7d6774a78f6f93\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"ca7d77b3f5ab3472\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"d7247df52776554c\",\"/knowledge-medium/src/data/targets.js\":\"6f82e29a10345e98\",\"/knowledge-medium/src/data/typeColors.js\":\"35c6c5b16d91e4d0\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"e1dfdf9ef1b1450e\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"05a0052fdbddfa84\",\"/knowledge-medium/src/data/typeExtraction.js\":\"5c1168a467ce7e39\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"15ed894560186804\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"9e3cddc90c1354e9\",\"/knowledge-medium/src/data/typeSeeds.js\":\"b2454c9fea1c3a22\",\"/knowledge-medium/src/data/typeTagger.js\":\"3df6a14adb177bf7\",\"/knowledge-medium/src/data/typedRecords.js\":\"94fc483d9f2726c2\",\"/knowledge-medium/src/data/typesPage.js\":\"ed7d343b999e0e0a\",\"/knowledge-medium/src/data/userPrefs.js\":\"f71018ccb313f103\",\"/knowledge-medium/src/data/userSchemasService.js\":\"16d5b3c578fabf3a\",\"/knowledge-medium/src/data/userTypesService.js\":\"31c491df496fe109\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"ae459174cfb95054\",\"/knowledge-medium/src/data/visibleChildren.js\":\"81736d764ae72793\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"9e8cdb9bf7a28f13\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"64ced3edd85f6d6e\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"4d42b8d1ae63d4e7\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"a923ab12eea90462\",\"/knowledge-medium/src/data/workspaces.js\":\"a8a2227c874fdf2b\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"7758f493e7788d15\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"40a9efa3eba7db5e\",\"/knowledge-medium/src/editor/atTrigger.js\":\"9d27356fad03831c\",\"/knowledge-medium/src/editor/autocomplete.js\":\"93f92cbb3eb6afd1\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"1fcd1a8a01197a26\",\"/knowledge-medium/src/editor/contentFlush.js\":\"0a8f01253877ed7c\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"2420aa82d1a04dc3\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"28cb745aa795d8af\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"13f116287828fba8\",\"/knowledge-medium/src/editor/insertImage.js\":\"95cc404bce31304e\",\"/knowledge-medium/src/editor/openReference.js\":\"7a96c41998f78806\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"33d333f015611fe6\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"bd394ba5f71e16fc\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"cced70441310574f\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"3cc8a707ef9afd9e\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"5d07f16c7b5e1c75\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"6547dd90b8e0c445\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"165f2d160fd6a10a\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"b535ff6437c8eeaa\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"1dfbb1ab265674d0\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"f9815b2f5bf19d66\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"fed5a7ec53c6e768\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"bd86111d63bc623c\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"909fa817ac3780ab\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"c59aa8c1fbe61d04\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"eed3fa3de8ec9ce7\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"aa7eaac39faadac1\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"c91dd3a0339dbc49\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"f246332edb9991ea\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"83ea7e652cac3d12\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"62f573de658f06dc\",\"/knowledge-medium/src/extensions/core.js\":\"af5086fab7d19df1\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"de6163b06e85ba28\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"bc2ea9069d9ef8d7\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"52103dc4d88a2ab0\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"7d3c909b03537b92\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"2047843286800abb\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"6fe6713c32921a0b\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"f759d3a272c5b932\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"95b3fa772ae85b40\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"00f595755ceb608f\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"25987a06aab6d809\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"dec081bce29efd5f\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"cbc39c6035a579ca\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"903b92494281f7de\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"c906583235440409\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"00c1482b4b102ab9\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"a18acef87577fa04\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"61717155e14ee071\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"1fabc3be527664d5\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"f29ef1757048f622\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"4a5cf56641f35a2c\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"dfee42dd62fe8a6f\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"d0888af5027cd745\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"c497cd89d055e2aa\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"dc60445cdd881390\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"7a550e88b9920101\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"48fba9d2b3ca309f\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"c7edb2bba775c2ba\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"814c3e355ed134a8\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"724ecd3d77038490\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"99a7d6c9ee2d9fb7\",\"/knowledge-medium/src/facets/facet.js\":\"811db2af5ff82518\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"30f271a7b46d4342\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"3387bee4daad5e26\",\"/knowledge-medium/src/facets/togglable.js\":\"91b4f2ff1012fa37\",\"/knowledge-medium/src/facets/variantFacet.js\":\"de05d8b60d040180\",\"/knowledge-medium/src/facets/verbFacet.js\":\"90ec1197a1823298\",\"/knowledge-medium/src/hooks/block.js\":\"fc2928b6178b4ced\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"3402c135ce57f516\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"49cf149c79cf23e7\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"a765dcfd4d54e91a\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"79b2c1ae82ed23c4\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"e141c4e12ce5e623\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"8b1cd6a611532f09\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"5d1ef0bca328188d\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"6a0b2560388b1ca5\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"924e2ce4b81092ad\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"275461c15962599f\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"318855ff7a19f884\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"d4f5fa0ec8c835d8\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"20f25378efa807ad\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"f496cd991d0ce000\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"0825d2c100e37177\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"b3728a6b804212a4\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"59a77d210df9a8d4\",\"/knowledge-medium/src/lib/utils.js\":\"c9535742a3847299\",\"/knowledge-medium/src/main.js\":\"7e0c477653b70fac\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"92b8704c1c42254e\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"41dbe6cb3a954dfc\",\"/knowledge-medium/src/markdown/context.js\":\"76c893ccb845253a\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"a90e86639e350276\",\"/knowledge-medium/src/markdown/extensions.js\":\"e0d9fb1d5a4e60fe\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"2f2cf870442b47dc\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"6da0b0e951741456\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"1396901d5ba0c905\",\"/knowledge-medium/src/minimal-editor.js\":\"c6b2557d8a45081c\",\"/knowledge-medium/src/paste/armedCut.js\":\"5d0ecae9be250a63\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"7e24f0344f82fa48\",\"/knowledge-medium/src/paste/clipboard.js\":\"a4aea4cff2c29e68\",\"/knowledge-medium/src/paste/decision.js\":\"1e313003580f50a4\",\"/knowledge-medium/src/paste/operations.js\":\"606e7f90e679d58a\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"dfc580d997db254a\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"7fa761cf4d4394b8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"e71e1e6c43c7882b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"1b73576aca57d79e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"f79b4be2fbd7eb0f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"651327b64c1297e3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"764d4d4b0e987b30\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"abeeaa479441c960\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"d501042821bc9689\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"1e547a388b89ddf4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a5ed00c4b043a504\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"efacd33b0e37a3b2\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"04c0811b4212bcbd\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"b2cc5cef69e8797a\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"e4997564ca053526\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"098c7269ee860913\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"1d5512198dde24ce\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"9f05dc1fbb2cc629\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"9822284e75b18e9e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"299a1211bc5b4064\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"ef9be530ed8b5c2d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"dd39846e527e6958\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"60e0efdbaef45fc6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"ea7201ebdd95cf1d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"745cf40c0f044e27\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"8e011036e2ff7539\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1f8d6eeabd0a909e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"a507855f92fe1239\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"c6c382190c470869\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"e2bcf5a584046e59\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"34103b5a6719c157\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"a9bdd6fb343632d6\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"97eb5fd07adbe5e7\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"55ab91283ab069ef\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"4d6d6e91e0d46ef8\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"e543452841d48e83\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"2b2925fb36a70c64\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"6689bae49d93aded\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"b5be263d9e300f7f\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"83b9edca0812f09f\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"118b24d1124a8968\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"596c3cf39083c68e\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"d8e0eca55f72adb2\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"a680c32745f8c897\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"c9687f49bf2809ae\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"741af93f1252b17c\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"aff473d13f43c83d\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"96be87b54dce32f4\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"a9b01e6403a62057\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"6e97f15efa5a155a\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"0a0769b85b6db853\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"34ecf4d736903804\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"42b587d2e8283d03\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"150f52e1db59aefe\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"114d99bccfc31661\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"e10d6277550362a2\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"0fcc53a3e7e35b28\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"69e2b60268cf2c42\",\"/knowledge-medium/src/plugins/alias/index.js\":\"81f395c5832daf5b\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"f63ae7f6c24b951c\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"36237fb3a5b909be\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"3a39dcd8d83b2dd4\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"43502bdd127d4e72\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"c5bc522771fb6bc5\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"22a8521f6ff39746\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"f2c523c67b769be6\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"d5c9c23296df3150\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"374acfe00eceeeda\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"cc0286b06aa38afc\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"2f8f549dca5d4ff4\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"8361d8806dd71a7d\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"1374d63b67e60918\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"17f353bd9bd8e5f6\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"898db48384fc1522\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"a19e104b499e220c\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"a9f7329e90a49c17\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"0b65daac3f09df54\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"1bc362e20d285d30\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"8d07d8c4d013e471\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"4655c56f2461122a\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"eac44a38247e41bd\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"a588ed3ecc423b43\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"82d4e377b0fbf1d7\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"73628a078d52460b\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"900b9338e5de06ca\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"2ab61901e4979c3d\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"24bbfe143134a912\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"bb0f619dc3f3c648\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"519630f6794def4b\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"5a30474617e57ed4\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"14b9961016e8ec6c\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"41d71ec50bea6a63\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"f072e46764ca9225\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"8dfd6aa517146653\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"896d9faab354de48\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"b65665024b249317\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"51dc340df9f879dc\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"14125dbab96740f2\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"3744e49aa41b6e41\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"a25acb919e5e124f\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"12adc30380a2f3b8\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"11480cfa910c9430\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"9b15e95301d258e4\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"dfd3d2f45862cbff\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"fe3d585638d33d6d\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"1058a6a856f42c5a\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"7f27fee6462f88aa\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"a45774731f4fa011\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"069910dabf079866\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"3a0e2c8811ac65e7\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"f8beb0b01f2d800b\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"1cacc29154109211\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"2614d3c95418327b\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"5565a13122534e5e\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"b965fcb2b09e4ac4\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"cbf94e4cb7bb7a6f\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"697b064d59df2257\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"f6031261665fd0fa\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"300f064688da55fe\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"8d7af253ecf8ae26\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"44ba63ee96c6ab1e\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"16f8edd6b31f9ef7\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"8778d0e121ea05bd\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"7b8c85ad8584c2a2\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"8cdef52b2438c840\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"349b79b9dfa6fec9\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"e74f95138d329547\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"f115de98a1ec4b02\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"85b9aee824d7a110\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"8402e0dbe1eaac98\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"dcb4d61a0e6a6227\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"2c878f4634ea5d12\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"ed5bc53622ddd21d\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"fb6925177e8d31c8\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"5eb358683a062af0\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"0299a9f1ebb225cb\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"78bc0dc7cac640c7\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"858936f6768dd737\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"d547a38b0faa45ce\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"623601a57d7a8f84\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"63276ae6fbcfdb12\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"e8820f5fe5b6c8c1\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"3810f798feb51483\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"1af8c81b64c957ab\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"55f4122dec2524e9\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"ced6766c43bdfba7\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"a1c9930eed71e0c1\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"c518a5039cec5d85\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"a514083df3b299b5\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"ecaa8b063fe595d6\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"35d72b9abf300b87\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"12b2334da90104c0\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"384ee0265dedb2c3\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"361b3cd52528aac6\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"c96f783400fce6b8\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d9cd9dbc88b90c3d\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"a532794a274783de\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"0b1b42d8efbad460\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"88f6d2b8602c658a\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"eea1597156543483\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"8c3922ee0321df70\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"50e2ef49054d1997\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"3e5f6a199709358e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"206844c1490fdc3b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"0cc4ddab7a47afc1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"f7c1afa97e669c3b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"7412f6984bf6da9c\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"ab73a2634f5ce091\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"1dcabe0ee66a6885\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"229cec1b9aaecbd1\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"d11d6b716d8884ab\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"b05a8680a2d8b5ac\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"f554ddba217cd49b\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"ee4e3771241d6377\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"660bab3acaed272e\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"dc152bd5897c475f\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"d7043753fa26e276\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"1cc243c811db25f2\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"78ab893fac1905a7\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"f53760a401ce5c93\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"6b6cb82ac1927ef8\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"6cef688e56561963\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"bd189e55582cc01d\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"595c088e159bb071\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"e68c69352c7ca644\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"18e5373fd138e081\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"3db11957eb5b33ac\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"9b9d8c4058315356\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"c6c2900fadd2982c\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"ad59abe2af37d9ec\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"a63797d9ab155228\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"45af106baa000e6e\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"2766fe48e2b8d8d0\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"051449ae89787109\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"2255072c65f898d4\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"72c17645cdd02db4\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"7add2a5e23e310ed\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"d00cfd882e5dbd4c\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"43d4065733fe4406\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"d11cfa59c440a6bb\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"c28c41feff0d7f20\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"a15e3cc2199fbdec\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"7ffe91fdf554f76f\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"c23fd5691de83664\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"45029c28ac696a1d\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"e536c0eb41bed97e\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"857d36a60b1dd6d8\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"40439a6d8e90512f\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"2bac5c3f60e32261\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"4f0dda2ee86ddad1\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"20c63b16ba60147d\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"9dab1c31fe93be87\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"f4d3b72b08b0eb9e\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"cca2a05520561c6b\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"8400088cb44bf83a\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"9fa5f73526b28e0e\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"d04e924351893463\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"83f88366da694df8\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"d2ea759d1922d91b\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"de0e889ef2dc4502\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"119f29bb2658d0e7\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"6fecf99a211087d5\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"922b54f78d799d7e\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"b86f4a85fd53182c\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"9e725b42fc257195\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"c493b0b643668604\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"c96ac6aa119abbae\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"c54e7e53ce6af2a3\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"9162eedd88aa0261\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"f998b455c0d642cd\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"ce39f678569a5078\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"7faf7dd8129f0ac4\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"59170795c3723881\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"a95d88e0cfb3e714\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"296213dac46da93f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"b800aa677bf078c6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"5f0ee8db2279f68b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"439ec2d9763b6e08\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"8a1ba89f0ff10621\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"5ec4b36780cbf1ca\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"86a09d56c4938b77\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"dc5ab6a3021053d4\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e4fa45fd650cdffe\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"6ed33cc686816730\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"e8f94e470f8f2ac9\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"43b4eeee4fd61084\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"f607e6aac7b04b96\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"99f36e9a9e2f4e8b\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"ba594146aeef9884\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"2dbe77625dd08fa1\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"4f9b66f77d135efd\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"6f2457873805c9a5\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"190261bade9eb8fd\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"8ec696ed427d367f\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"ce3303a0f9b61120\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"33f0d3ea749af21f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"18cc7b2df085c1db\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"fa7c4d3103f265a1\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"9648e306c750cb1b\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"dd753b431272018c\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"9c1f97c5c83823f4\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"f7b9febb1b499e3a\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"1a0805e75137ae76\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"06e9cad1a8f87748\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"418443348ffcadbb\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"6132d2cc63d9f911\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"d909b2a91052b13b\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"844407319913abf0\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"becd8225e772d4aa\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"44d03a8459d43224\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"7be7f2892ca0a516\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"819291eb0f858f27\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"a5495e33983004cd\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"f064727cb53d5003\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"4f9a5f3f8b7206a4\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"3e26bbffc294702f\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"04a00417276efede\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"69e20a7991b73099\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"b852c7676731ae7f\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"47fdfec7afd71499\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"27a30c2b01bb0c53\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"0ecad4724ac2066a\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"f8e6f938c88d4c97\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"6d8b4cb1557f2a19\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"e557914efa633129\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"0cafcb8e73f25c4d\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"38a5c9d25ac4866f\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"823796cd5d38b9f1\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"e3891c25ba5112bc\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"27168cd1097ac202\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"612b478ec68f5789\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"221d3a40c1b3989e\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"e81d2c7bb49842be\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"5a72fa9bae7d0cfd\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"b84a1b67b29027e6\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"284279e00aea47d6\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"cc4a5165a6e29e7f\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"e54a0a77d4a88f52\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"ad75ec3cac7011ab\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"9d220a7e4c746c80\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"450752068115899f\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"58c550aa546c4f68\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"d2f2ba6d2ddac149\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"ea1a83d8d29d19a3\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"fcf91ebfebeba38a\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"1aa4b146c706f929\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"f6d044c643a3fce1\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"490cbdcdc02c070f\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"22a83d6c3dc7a7fc\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"be48fcd32a715cf1\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"239d313c05c830c3\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"f2083a88b41579e6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"d76101608478edb4\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"d9dc9d968b88475f\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"7df2e30d1eac298a\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"dc04643d958390f2\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"e8e49038e8908556\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"aa124e309d93ed1b\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"d775112339be0fa7\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"958e0e97250257f9\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"4af807301cc9f891\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"580dedce8740f334\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"dbf9f18ef0be1408\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"ac7dc2dd396cef7d\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"2b8f34ab0a60af3d\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"123d0c7673fe8021\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"e24cc484517a7ac8\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"85bae42bb80a221c\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"92f573c11fdd8dcb\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"a091656e69929c41\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"777e0109a089358c\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"6eb0caded7d0dc90\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"d28b19a49481cba0\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"8d39a218fc8ba718\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"70d1231da1448a8b\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"1217f15d04a524d4\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"bcabbcbee0a7fe58\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"9b3b5d88cdb12ffa\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"c49c09ea15dd0c95\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"dee2bb6a3a84b263\",\"/knowledge-medium/src/plugins/geo/index.js\":\"5958e54a0dc75ae1\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"97c75fcd057eae1c\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"dfa85d2009350fab\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"8fb7b5b364d17a3b\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"aba9c7b1ef25917e\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"5dfed1d249ad92e3\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"0ad7e407840c6c4d\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"cae37c3d8f6cc8da\",\"/knowledge-medium/src/plugins/geo/query.js\":\"1d85b7adef98e3c0\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"bb42efe9f23e8b20\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"3f989a793eb1357e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"680eabaea046a91b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"eddd59b7e2754c9b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"ce8a670bee495c3a\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"ad751e1b7ddc476c\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"50b3ff3c6276c651\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"4e405f9b3b7031d4\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"fcc24f602be87328\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"3fb1e669d45f1528\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"8453e596b94d87b4\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"409657e1370c1ca1\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"fc7d4083dbb6396e\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"8ccfc9e08a44f8f3\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"29de7779f3271595\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"7ae010c09771b016\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"0ff434694e2e4d40\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"9ce1af20818ec1df\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"21fe0e0573f54e59\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"4104232ffc607f94\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"d4772ec3da8c2fff\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"5a8e3b0c18639ca5\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"b53c6e22d4a1b4e3\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"3e30e8053e2289a4\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"4f4ac3777bf86c84\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"024a503477f98eaa\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"401c1c771527785c\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"49062f67d8b3f003\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"729f3f4f6e790b0a\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"69c01cec7e7d8b72\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"1776d8f9d9b88cbd\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"969c1442e349b833\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"7409434881c7db76\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"931152f7657674ce\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"b94fd98664800b97\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"897a0078659ac951\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"28532cbf2ec5917b\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"b38e9580e9e2e793\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"078fc376602c03e1\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"e6ea1bcaacd72f73\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"b80e6de011b792f9\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"b649deb54e2e1205\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"ee7259580c875f35\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"b38ee3e211079ed5\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"5b63988ad592e0fc\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"97a679dbb7339e2a\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"38c2630485ba2db4\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"aa361b2f5a5ca6c6\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"722102fa38a8c7d4\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"8d6208407a3f7365\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"184cae5d3716b1bb\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"a590e46b1f619cd8\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"c9153d22366f23f0\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"b9588627cfe1fec9\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"46d5d5ec6ef9aa99\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"dbb164bed99a21c8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"e2d93bd2bc275a94\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8d2312dca65a784f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"c74d1a676fd9621f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"c98527883505a454\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"233634fccf8017ba\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ba77c68a390f90b0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"fa0808b99c8769f5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a8d42cffc61b3398\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"2acbdcabc717de36\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"6cc5ebb777c3efd3\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"f4dbe6eacff7d679\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"4a764bd118bc9990\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"4ff4fc120a142228\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"5ba9f5f66812374d\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"4b75ab323c33e522\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"f2631fc27f8841cd\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"b86d1d9bdf9d3c3f\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"6436732492e7af3a\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"dd058c47fd30e7ac\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"e1584fd4f2b04074\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"1cd9e09e07e81c98\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"c20b5ebea604e697\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"4307e43fcf8e50a6\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"6c6fc5498d284536\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"fcb23d4487db81e2\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"c4e988a5f4c6eb7b\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"dd0e7c3c015c8df2\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"720a17c21a431727\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"64c28b6c10a54ed1\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"3bc6114410860f61\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"fe5082f3e70c66cc\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"fb1bb49801653482\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"2cea8d2906b0fb88\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"23580fe8adef91f8\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"0f9e68e82fd9baef\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"ae22b396552a9740\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"8ba825241eb2d605\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"c0990e96324d66e6\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"48081a6023854b73\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"1ea310094cc8471e\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"adedcbfa56ff1e4b\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"6b791cf6b0863a05\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"08e6fa9a6c78a5e2\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"0eceb30451e74540\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"daa691b987f59368\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"b6c5dc18e03d538a\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"b57f4d78471ad211\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"ad07f789d66b05f2\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"188a69c30f71f066\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"74a8c1dd79057ba1\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"003733894d89555a\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"0422c0d489539cd9\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"ed739f0efbd1167d\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"c53c567c8b6ea670\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"eddaa725789b6110\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"e73f1e06b76d04c2\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"27cab7f1cedd560a\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"9b4c295bd1a2fd35\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"ee5c8feb3ff9bd21\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"caa0a326a5e97e59\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"899d58e311791274\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"59c3bdb4fe20ed1d\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"736f48cb2e4ebfc3\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"5021f79063b3cc23\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"ef6902716cc48f1a\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"f21d8be8440eaa26\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"485efb78611c58c5\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"c0a39320f17f9a7a\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"3c174c1c3e1053d0\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"17343f4c6e525092\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"41adcd032d15bd6a\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"c11b33a58b6243ed\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"e444a6d09e8d3fb1\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"2f670a0ce7034474\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"748eb371c9e148b6\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"6cca82b90be2514c\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"6aa9b01a308d331f\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"573fbf38a29bbab8\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"58cdd0a2bf79e687\",\"/knowledge-medium/src/plugins/recents/index.js\":\"db699696db9f9ca9\",\"/knowledge-medium/src/plugins/recents/target.js\":\"e7ddb46032af488c\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"b37aaf40e89049e7\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"a385c0635f80ed97\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"df5428d795d15d04\",\"/knowledge-medium/src/plugins/references/index.js\":\"206afaa75bc9eab8\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"9c30fee805ca30c6\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"11f1eb28f5527d25\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"a64885d88c406189\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"067abf0bb6cf5afc\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"b6389b05f47159d7\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"f411f93194e2708c\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"29a1b028d4268e87\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"6e4235d62cf1880a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"ee0e140549be62c9\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"eaa732e2a0a22756\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"915fd1ed4e39757c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"fa11b60cb8ceba06\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"0adf094407b2cd77\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"d7bb38ececf7f24b\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"fd4af704a80ae04d\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"a03624886211a198\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"24d7c558d41ce5bd\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"01fa6ae5d104d296\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"c772c8134f4ce1f1\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"6a09bd1679022492\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"b5de5c11ff85f205\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"71357d9816f2e7be\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"c7d41ce91a85ca82\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"fdd066288df297e8\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"240306fb255d6e9f\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"8801c709867c301b\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"c10d905b42be27d2\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"0b51264354a3d3a8\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"b852f55f3519678a\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"6fd99053835e97c3\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"431b846cb57040ba\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"5e98bc1a03734789\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"8127b00888bbdd6b\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"958ac3bded5d49c7\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"3736c586a28ac78a\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"6f422fae8faf18fc\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"a53d97d6106c1eae\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"79aa4cd961badfa6\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"1740882634ece214\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"95ddfaac6b670dc3\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"e8255f4affb422e5\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"fe390c04beb4963c\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"1f0e9cb90ec91822\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"313e5e673a761133\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"2e044c130a342da8\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"2bb36f2e0582148d\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"f6f5eb13ebd2d549\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"8c827a23422d7559\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"b582cd2e3f6adba3\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"3d95ed191fba435f\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"5d29096325ac354c\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"af9122fd871e5ba4\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"26175fdb80779951\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"c0f23cb900a04d66\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"764a388ee01a10ee\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"ca8e9ae1488dea0f\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"afbb42e07882e0ca\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"db9789b946290397\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"2ce98e27116e9d7d\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"5e50c77a6dea7011\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"200c0720ed673395\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"a9bac79b94b0cf31\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"a3d9b6a8a11462bd\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"ac77616b9ae0b4e0\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"9877114e0a24a8d4\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"0042e4237e221a88\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"1c9c56d12f87bed5\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"31bfd6c1cc8f648f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"124a29573fab760a\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"a68850a5148f760a\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"fc8cb0a7e8819389\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"82132ede93c524b2\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"3702ef6fc2aa7843\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d0121885d6b4f29c\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"722450588ac9a5d5\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"2dce4b295a30b14c\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"4295baa45d818423\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"00a2194e54e187c3\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"e1dd329642dc1416\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"7b469c64cc82dcff\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"bdc88523f2ab64c5\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"b0bcf98b55a09872\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"f6b32d524ea31b3f\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"af4dfa22d1aaf926\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"9de1c376a248e329\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"687dccb5a4c1ec4b\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"fb24a9d0700378b5\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"831453e9261068c7\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"06252cde5ad0e857\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"67e3a67a825b4bb8\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"8f766c86344adc29\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"63c6625eab6e8678\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"e2f622161b82ef26\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"50a6068cfd5dcf22\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"fa6c5bcd150ceffb\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"09bada0af2cca0f8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"965217b128af10e4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"c7c4c7c28d07a670\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"b56b5bed6e6d5aac\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"89bda777eb953763\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"bddb72ca78b3b784\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"4de88feb72e04503\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"7b94e6460fc3e980\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"f983628d6c082e9b\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"a41dcd2baf1923c3\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"7dc0733f5942a653\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"bd39a2236eda785a\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"a277dbfaa5155ef6\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"d187f174ab562848\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"63e359bb47704b1e\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"6cb9f9637eb69e76\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"eaa54a55214e7115\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"fae3a8e0811f948c\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"dd570c2be2b7f387\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"214a15c96bcf1010\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"ae1a2b2565779ca9\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"1d6c29a8b0db89a7\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"b35a5e2948f244b4\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"eda8d4ae1fd71c0d\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"03e9da46fffec64e\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"fdcdc5ace4309fd5\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"d6189c358519889d\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"0104a0a3dd1e4c0a\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"9888f0a264b6d051\",\"/knowledge-medium/src/plugins/tables/index.js\":\"1e22c177dc316453\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"658c7ef5088f04d8\",\"/knowledge-medium/src/plugins/tables/model.js\":\"b8eb647f5ed09abd\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"1b29c846b0dfaf9c\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"fa28ab8f25d9a562\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"a5220c1c4a781ad0\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"a550c47716803981\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"855a7f3d396dde98\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"200d6a289439a071\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"32b581ca63428697\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"705ef1f427012aa4\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"6ea873800fa5223a\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"1a3ff54d8b6f7654\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"71ca3eee7bbe9ffb\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"4638375f63eb6449\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"3a1bcc653c0928d1\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"ef48f1c640aea537\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"9b6179333d632196\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"528494fd7776f24d\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"ecfb338e147997c1\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"90f0f8acbd78e733\",\"/knowledge-medium/src/plugins/todo/index.js\":\"8ff3e496f5b90603\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"21d67a3bad57d885\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"cf0d8fdcd317dd4c\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"f175f4b761a31750\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"a430b5c4d75ffb6d\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"1c67b5e1956b8e3a\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"f65535a0c0a01da6\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"6f8792b4ef9b9561\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"a0f43e4620a25461\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"993d95def8e723cf\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"13c23a27428ee5b2\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"394f0bbe9bb8d854\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"b44f92c3738d8311\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"c290c6f1736b9e4c\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"80d83aa418a362f4\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"6ee764a96c639260\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"793c72784b7691fe\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"7ddcfced16fa3af1\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"f2c8225d06b853b1\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"5d9e60f8f6fd6ff9\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"3d56467a31a9be8b\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"4a9167998bdcb4c7\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"4029d30b56fd4306\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"b0b5214fe649de87\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"164f5f5f08976472\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"8f1255d37540450d\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"bdc5aed8251c2a7b\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"837ea38310886c7b\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"4a82ccd1f66712f5\",\"/knowledge-medium/src/registerServiceWorker.js\":\"de8b774ce06a513b\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"b24c78f58add98ad\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"f7d1057d9921ddcf\",\"/knowledge-medium/src/services/authStorage.js\":\"3a68957906f5a612\",\"/knowledge-medium/src/services/powersync.js\":\"fe32267a12aa7fc4\",\"/knowledge-medium/src/services/supabase.js\":\"6617fda986f120fe\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"a140338d3941042c\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"739cc04eadf81b5a\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"6f3cd6b4c54362d8\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"814a3198324074da\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"1db82a2ee6842a9f\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"4f6d748a155a333b\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"af3a8cdc622e494b\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"178b0be6850de0e4\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"978c93c7d715640e\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"f14aecaa3f94e108\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"f300e25301070eae\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"b2eba3d6c830d04a\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"2032fd18c50256e2\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"cb54734d025cceb7\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"3f8ad99e172db2df\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"c1f10595b0453010\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"d5b88f725a308a6e\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"a6b74d698711906e\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"42b9f8e0b633d14e\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"744144d6e7b52fee\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"a12ecb3e7d25e48d\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"2d0e17b6419b937f\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"3767d99eb95f866d\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"3a43efa2efae17a9\",\"/knowledge-medium/src/shortcuts/types.js\":\"6330462ef2d94eee\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"cd4bf2cd2b958fbd\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"9c254525d27558ab\",\"/knowledge-medium/src/shortcuts/utils.js\":\"59e404b22c2b0072\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"00976efff997f1fd\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"2009dcc4e82468c7\",\"/knowledge-medium/src/sync/byteTransform.js\":\"23b940ced4591719\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"3703da905f96987c\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"37b84cf8c4d0de4d\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"8a193c21e6f2af79\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"f217ebc432491956\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"91185d28902d621f\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"b0daaa5443c76d55\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"8632c04b3d310bdb\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"547174ad9f485fb8\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"17358dbc81d83dd7\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"a8e11d664c7ebf02\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"c8106a50cce044ee\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"fe7c3a2422bffd97\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"4ab7cd203675080e\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"aa35d7bbb5d69686\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"caaa79ee122d4453\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"5c3b4eaa717d20ac\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"fd1eb47185453f97\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"f60d7ad77974328b\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"c9a60cb7eadb30d0\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"5674afde7cd9dc01\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"bb03210e4e389782\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"4ff378bed68ebff7\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"bedb389f8721da56\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"d129f8014c023c73\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"0329846e6e3c97f7\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"6c065dcc1f6d3b02\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"1a742cca325ded83\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"31f6e0130d76f99b\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"824eabb83f23ed81\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"44d8f1141af432c5\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"6500d04bd0d5c716\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"295f7e87d33b9a86\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"25c916290c3e61f9\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"715d3096176b0257\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"6688ef9cff0d2088\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"dc27e8c1f96a7df5\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"57bef433cd3e375a\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"3843246cf64bfb12\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"54cf2c9b5ff3078b\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"bbac323e20c5efdb\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"19d2dbec935939fa\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"2db9a70af7e8ceab\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"da80e86e539a1bff\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"6fbeb6c254b2efd6\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"e5e910958c908541\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"9192ccc61a17c17d\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"25b2022bb10fb25a\",\"/knowledge-medium/src/sync/transform.js\":\"6b1dfab908a44d54\",\"/knowledge-medium/src/themeBootDefaults.js\":\"cd42c6ff2e9318e9\",\"/knowledge-medium/src/types.js\":\"9f8017879d20e475\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"37df23591e336f40\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"52759d005d8066cd\",\"/knowledge-medium/src/utils/array.js\":\"a4624475dfab9f0f\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"188a765ddea34f4d\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"8587f3df609d6535\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"9e620e12b003b5d1\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"10edd17b3e6eebfd\",\"/knowledge-medium/src/utils/callbackSet.js\":\"28f8334ab9ba5749\",\"/knowledge-medium/src/utils/clientId.js\":\"b9d7526b66360d06\",\"/knowledge-medium/src/utils/codemirror.js\":\"e992951c0363c278\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"922276cda58b569f\",\"/knowledge-medium/src/utils/copy.js\":\"501c61126a895fec\",\"/knowledge-medium/src/utils/crc32.js\":\"8534defe3ddf7a96\",\"/knowledge-medium/src/utils/dailyPage.js\":\"ac23584b8889c6b8\",\"/knowledge-medium/src/utils/dbForensics.js\":\"22c1b6afcfc796fd\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"d27be9dc62e6c34e\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"11314da0526cd99d\",\"/knowledge-medium/src/utils/dialogs.js\":\"3fbfa063a2e6a395\",\"/knowledge-medium/src/utils/dom.js\":\"255f3e3f50568a48\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"f9ed7c883e224930\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"88f8e64433bafd31\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"a1416aa8c0cb5a64\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"c88907a797a3d6bc\",\"/knowledge-medium/src/utils/flipSlide.js\":\"cdfbc577eb90b64e\",\"/knowledge-medium/src/utils/fnv1a.js\":\"3e77067dd1415991\",\"/knowledge-medium/src/utils/formatBytes.js\":\"98904e32a0c6c9d1\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"daf1fc968655ea42\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"7ce99a4adbeff6af\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"a4af72c5437ddd78\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"d60b40eff360db75\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"3165f87769382f20\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"b832c97603126fa0\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"3f3e6fa07f723ef8\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"e4a5e95f0293be6a\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"b2429778aa862c8a\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"7e0f31abd070559a\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"025142f347092f9d\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"67105c1a43054a34\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"83b431a339cbe009\",\"/knowledge-medium/src/utils/markdownParser.js\":\"9f27211ebbac5a94\",\"/knowledge-medium/src/utils/memoize.js\":\"47a051cbac22b6e6\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"bc894bb25846cf4b\",\"/knowledge-medium/src/utils/nameList.js\":\"6e24e4cc86462046\",\"/knowledge-medium/src/utils/navigation.js\":\"837a4bfdf270ec0c\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"a2338a2061cfdcf1\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"3429ee6d36da8e59\",\"/knowledge-medium/src/utils/panelClearance.js\":\"174df3cd4c5511ce\",\"/knowledge-medium/src/utils/panelHistory.js\":\"715f53c95162274f\",\"/knowledge-medium/src/utils/panelLanes.js\":\"defa27fdc7cbcdd1\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"2d88185b4e218e2c\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"077e5eaa5bb6579d\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"bf413d2a4ee3167f\",\"/knowledge-medium/src/utils/platform.js\":\"9c0ee4524036f4b5\",\"/knowledge-medium/src/utils/pluralize.js\":\"a618d4413c28bdc1\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"dd41a6ff1442cca4\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"bf6bfcb98086f95a\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"01d615baba9d73cd\",\"/knowledge-medium/src/utils/react.js\":\"15b98c9c55b61efb\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"dd17d8dff94ed3b9\",\"/knowledge-medium/src/utils/relativeDate.js\":\"214733cf65b0b19c\",\"/knowledge-medium/src/utils/relativeTime.js\":\"7d0cdde5f75832b3\",\"/knowledge-medium/src/utils/renderScope.js\":\"df637fd5afa57a0a\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"c305fd330c466696\",\"/knowledge-medium/src/utils/routing.js\":\"20e747d32798f00a\",\"/knowledge-medium/src/utils/safeMode.js\":\"9f7464d54a4e445e\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"85318d768938cfe1\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"e7d08fee3e25ae67\",\"/knowledge-medium/src/utils/selection.js\":\"b3479f34ecdd74c1\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"eea9d672c8e4f171\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"bce6b0061dcbf9aa\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"987f1b69dd55898b\",\"/knowledge-medium/src/utils/state.js\":\"2c5c125503fb72da\",\"/knowledge-medium/src/utils/string.js\":\"542cf6ee1ebb35b3\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"7358ddb0d2abb7d5\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"f17491136d6ae631\",\"/knowledge-medium/src/utils/toast.js\":\"c484604a9187df70\",\"/knowledge-medium/src/utils/toggleStore.js\":\"c00054f18677001e\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"b7d7f10f72b2ee00\",\"/knowledge-medium/src/utils/userActivity.js\":\"e88a8d0ade817e41\",\"/knowledge-medium/src/utils/viewTransition.js\":\"d253c7a7ed4747e9\",\"/knowledge-medium/src/utils/viewport.js\":\"13d7a0e2963e96c9\",\"/knowledge-medium/src/utils/webLock.js\":\"6806ecd51c003dcd\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"58a890b30e25342d\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"bf0882ade26c2ab4\",\"/knowledge-medium/src/utils/zipArchive.js\":\"3670b9c9b1814056\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"775c00856e0be3b2\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"4fd36cf472dc0088\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"2d041d56f1b9b2c5\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"91cc3bf3e0863c68\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"c0934e8e8eb7995c\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"67386c16c5c910f0\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"ea593e52eb0ebdd1\",\"/knowledge-medium/src/vendor/react-dom.js\":\"a32ba4ec3f316dc2\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"0645a94e9f412b4c\",\"/knowledge-medium/src/vendor/react.js\":\"ff2f76c61d8b6d31\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

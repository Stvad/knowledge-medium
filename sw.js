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
		buildId: "57fdd0a83bf6-8bb5a2b0",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"159a882ea46ab86d\",\"/knowledge-medium/index.html\":\"159a882ea46ab86d\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-DSprsoSj.js\":\"371d6e6545b73a44\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"cdc50cc937af0fa0\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CeVYUYOe.js\":\"34179dcc344d8a1a\",\"/knowledge-medium/chunks/FacadeVFS-C4KEIP7U.js\":\"1474eb6504f90010\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-jvdUYOXf.js\":\"4e08b4f8fd493184\",\"/knowledge-medium/chunks/MemoryVFS-D0Ejg00m.js\":\"2713bdfad676b7d8\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-jHbIIMB-.js\":\"cec18859b8f81803\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DeEfF1PW.js\":\"29b3b678481d9c44\",\"/knowledge-medium/chunks/Preview-BsM9ji2-.js\":\"70c6a5908871b918\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-B4rj1VQX.js\":\"87ac79f6873e739b\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-D_29clwp.js\":\"25148664a36170b6\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-Dl47PRY3.js\":\"2f4cbcb133c6e4d3\",\"/knowledge-medium/chunks/freezeExtensionImports-kSVGyq1C.js\":\"258701ce6236a603\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-2f8joDOg.js\":\"c0dcf3006150e515\",\"/knowledge-medium/chunks/react-B9_qGtTU.js\":\"4c22c55789a2e4d2\",\"/knowledge-medium/chunks/react-BbMcGzVR.js\":\"38e861c09837c220\",\"/knowledge-medium/chunks/react-By5UNsRN.js\":\"0ed24a9c4eb04196\",\"/knowledge-medium/chunks/react-CMdJbM6Q.js\":\"2f7be7f2ac5f4afa\",\"/knowledge-medium/chunks/react-CbHRj5yC.js\":\"f97e9d2c1694d7b4\",\"/knowledge-medium/chunks/react-D0RoWlfz.js\":\"16d0a1829909195e\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DVonpT38.js\":\"b54033d2f4a5c80f\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Bh0rufOf.js\":\"ec58fb481ec0fe4e\",\"/knowledge-medium/chunks/react-dom-server.edge.production-Dt-dX5Hk.js\":\"af4f2b81c1b9fa19\",\"/knowledge-medium/chunks/react-fcSoZZZH.js\":\"0690578fd05ec365\",\"/knowledge-medium/chunks/server.browser-BrQIAk6m.js\":\"f525737b8b937871\",\"/knowledge-medium/chunks/textarea-Cg_4YeOJ.js\":\"c133b2cee1d7393d\",\"/knowledge-medium/chunks/ui-DlBqk9Rk.js\":\"bbc7ab51429c2600\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"9b42c319ea0a882b\",\"/knowledge-medium/src/appUpdate.js\":\"aef176c53c78beea\",\"/knowledge-medium/src/appVersion.js\":\"8107df180be4c665\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"725e964ec58706a0\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"1a0777079ced9ceb\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"1bac4ac3f73a408c\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"5d1993549ed4b39a\",\"/knowledge-medium/src/components/BlockComponent.js\":\"aa09c63ade9e48d4\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"565a3ea370fa5cd0\",\"/knowledge-medium/src/components/BlockEditor.js\":\"5c2ac04b549505d2\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"e8495845fe6db768\",\"/knowledge-medium/src/components/BlockProperties.js\":\"02182af81df27392\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"05d923ae7ef73324\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"9c922181d39211ef\",\"/knowledge-medium/src/components/DividerHandle.js\":\"fdcaa21111cb5563\",\"/knowledge-medium/src/components/DraftEditor.js\":\"2ef73b4dda811679\",\"/knowledge-medium/src/components/GutterPill.js\":\"c04e013f91b8b548\",\"/knowledge-medium/src/components/Header.js\":\"27eb7696e7315fff\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"1187ad7eb03c5882\",\"/knowledge-medium/src/components/Login.js\":\"7d91617ca32d9a49\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"ca150dbe1edced65\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"2350bc350bab2982\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"f0aa78adbff9e58d\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"0a8848ba48864074\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"285cebcc8d196c59\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"a7ddc35956f1ab6c\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"65a3ef24131f7f68\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"fabdb7b78d145e3f\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"ec4799affc93ca98\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"6247dcde6c6d8c6b\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"6e7331a0d4208d7d\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"e7868014171165fb\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"c4a5d1e699a9f4c3\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"31e04660222c183e\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"886da9e5070b875c\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"722598e5fe7295b6\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"7a10d425913539cf\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"aa5693abed5e546a\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"f7b8e260a40bde69\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"a6ec4cec595965e5\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"6c6a789570f39507\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"b5406b18420efde3\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"80cde1d444680028\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"443972240e6f578c\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"18f31672ab9f97c7\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"d9a01c3b7bc39e58\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"bcf3cab32f1f9467\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"328dc28fd70a3a0d\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"62b87b76c8cefa0e\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"e7ff0b93889f9cdd\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"11a20ebd6f3f1f31\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"f1f566c08f8303e2\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"ff8e0704f9a058f9\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"ce6147069cf777d0\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"cc594b2c5f800ea6\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"119fd074888f0eb4\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"a9ebad52eeeccf6e\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"02f3a9a067e8d04c\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"f9e62cc86123b779\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"c35abfb38c080787\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"138953317a368ee8\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"e1833053cedacf3f\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"ab829d13565897b7\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"7107570ac8d9ebcd\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"d0b6d7ac9fcc374c\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"708b50dbc9611ee7\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"d566d604beef1db8\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"c89dbc4a090224b0\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"780a0df84ef862a8\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"fa943d0c10dab3f6\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"efc6c470eba34493\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"bd21327e851efa8a\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"610453bac07092d3\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"3162f3d86018bbc1\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"89611f41058d95a2\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"74b985371e2620e8\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"747221980b01703a\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"2d96b9c8ae13a0bf\",\"/knowledge-medium/src/components/ui/button.js\":\"66bd0a59821ab119\",\"/knowledge-medium/src/components/ui/card.js\":\"1c79f4b811814530\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"ccd4555f1c195cf6\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"8c36b79b64b72d0e\",\"/knowledge-medium/src/components/ui/command.js\":\"a7a445b7d0966369\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"7a63e0bf0347dfb9\",\"/knowledge-medium/src/components/ui/dialog.js\":\"1249cf24c80e2421\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"c2adde06677913b9\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"2357e13d174a9089\",\"/knowledge-medium/src/components/ui/index.js\":\"1ce0dae0f5ce0084\",\"/knowledge-medium/src/components/ui/input.js\":\"31ddc9980e1f6767\",\"/knowledge-medium/src/components/ui/kbd.js\":\"b88c6f1cf3987336\",\"/knowledge-medium/src/components/ui/label.js\":\"ff7d9910cad666fb\",\"/knowledge-medium/src/components/ui/textarea.js\":\"3fba8887022062f2\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"428a86ac400da357\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"40026de01fa6ae41\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"d103eef470df0fa7\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"01f512f28ae6cc71\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"b7f3d57f35225ff2\",\"/knowledge-medium/src/components/util/error.js\":\"9dffe137fb896c1f\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"65a969efc4da9f22\",\"/knowledge-medium/src/components/util/suspense.js\":\"0c7760848f0c925b\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"ff58f78e7d6c06e6\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"520e64bf2c4da5b9\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"6890c086a8134153\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"d585044a65a6d49f\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"807da736acaaa901\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"a6338984cd2ab46b\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"444ef023bf54c711\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"18af1d5723b896a5\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"7e50f5196f21fe6e\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"3a05133f283284ba\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"7a90bc3983d36482\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"a951399780f7c229\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"2a71a30619fa5886\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"a09318c93d95ab6b\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"d2cb368346d8b31e\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"c6fb434613db540c\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"aafb9370f6287967\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"3a37504007f68911\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"24d7d3945394ba1b\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"c98d61d44696ec25\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"510b74a50cc608ab\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"f5c1c51d52fd84fa\",\"/knowledge-medium/src/context/block.js\":\"ec5bb065edab7fcc\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"75f6933ceb815e7b\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"1bbb41d7ba6f3686\",\"/knowledge-medium/src/context/repo.js\":\"576fd491e324b7f1\",\"/knowledge-medium/src/data/aliasClaim.js\":\"ce8798c1fd90230e\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"2dfebb5a9a18f96e\",\"/knowledge-medium/src/data/api/blockData.js\":\"7773701dda79e1ed\",\"/knowledge-medium/src/data/api/blockType.js\":\"97062d1ccb1002c2\",\"/knowledge-medium/src/data/api/changeScope.js\":\"91b5ad62f6055f56\",\"/knowledge-medium/src/data/api/codecs.js\":\"79dc8c2b723a1afa\",\"/knowledge-medium/src/data/api/derivedData.js\":\"9585f3cebb7db185\",\"/knowledge-medium/src/data/api/errors.js\":\"490aa3c7f30367da\",\"/knowledge-medium/src/data/api/events.js\":\"dee145e9ff21c998\",\"/knowledge-medium/src/data/api/handle.js\":\"9a7d76fa5e5b5054\",\"/knowledge-medium/src/data/api/index.js\":\"efc951863ddf822b\",\"/knowledge-medium/src/data/api/mutator.js\":\"5b01f603adf9433a\",\"/knowledge-medium/src/data/api/processor.js\":\"ed73f72e0ab0f51c\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"26c43ec027b65abe\",\"/knowledge-medium/src/data/api/query.js\":\"601ad7dbc7fe075b\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"09967bccb3646149\",\"/knowledge-medium/src/data/api/schema.js\":\"9a7d76fa5e5b5054\",\"/knowledge-medium/src/data/api/tx.js\":\"9a7d76fa5e5b5054\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"453a9ba3f38ea77b\",\"/knowledge-medium/src/data/api/user.js\":\"06d6434e54f0a52b\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"54fbadadc4b40d18\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"6d8ad59d7ffdab74\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"1965ac3695865a6c\",\"/knowledge-medium/src/data/block.js\":\"5a5a2cea7087ceaa\",\"/knowledge-medium/src/data/blockCache.js\":\"a4f5da709032648d\",\"/knowledge-medium/src/data/blockId.js\":\"42a14b742472cb35\",\"/knowledge-medium/src/data/blockLiveness.js\":\"89994a64dd39047c\",\"/knowledge-medium/src/data/blockMerge.js\":\"58b36c7249954237\",\"/knowledge-medium/src/data/blockSchema.js\":\"b5664f547db8bc50\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"f38b09ba17110b47\",\"/knowledge-medium/src/data/blockTypes.js\":\"1563316d758ec128\",\"/knowledge-medium/src/data/childrenView.js\":\"1c192521f2c5c4de\",\"/knowledge-medium/src/data/clientContext.js\":\"46aaf613c80edc11\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"5f176fcf21d842bc\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"603a0e4b90e1a0da\",\"/knowledge-medium/src/data/derivedIds.js\":\"9d7f8ff452ff9cf7\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"7fb0933e85657ef8\",\"/knowledge-medium/src/data/facetBridge.js\":\"3ec645a570d76a47\",\"/knowledge-medium/src/data/facets.js\":\"245e7bf6c4abfb33\",\"/knowledge-medium/src/data/globalState.js\":\"3341c9042d001d18\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"0627b5087da2a7ff\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"74c59fe187bb3bef\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"5ae8df9a36f43f06\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"9ad13f106e1e661c\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"624dafac10cbb1c7\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"747285d4306aa455\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"af6f6d4fd611a97f\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"0285104df554854a\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"36f890fa9499e91b\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"02525c6d1098762a\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"ef1f899f9892696e\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"221f79df9a97f2f9\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"26debe2c9e41e3bf\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"f8f4f185fcfb6db3\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"7d9c558d5144e36d\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"6b9da6fc62479b7a\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"198ad43cd7f5fe8e\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"aa9016c481fdfa11\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"d973f85f5a63810a\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"6f3e082fe22fadb5\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"d08b926036ebfa17\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"e4a611aa8d70575d\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"e2587a6c9dff4375\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"f5aeda30aa7a3119\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"64eda0a81901bcb5\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"30939f1f9f7c825f\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"fdc347407d8e513d\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"a4348874ab39797c\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"9c51b6b8751f1448\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"46dfe109d5f790e3\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"36914a85921b2d9e\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"46fe63eafcbee3b6\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"3f7bfa36a6ca49f1\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"7738f88bde5243c4\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"cd5d33cbbbb27b62\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"eeb6fbf7eb0f7ca8\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"a12facf5a6ccc14a\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"c793fa03092df2d4\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"76d0f76fb312c3d6\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"d5f65476e3660454\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"3e4d967f36e1cbb4\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"df7c46c8ff32465b\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"7d8ebc3e78fa4093\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"14ddbd505add3462\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"dff6977e0d8e39a3\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"02c2f498e12e303a\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"d1dfe7373c6865e7\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"1a17b9e183052021\",\"/knowledge-medium/src/data/invalidation.js\":\"95181365138ae6dc\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"3596228c247fcfe7\",\"/knowledge-medium/src/data/kernelPage.js\":\"ae60356abbeed02c\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"8156ee26c7c044d6\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"0664c791689297e1\",\"/knowledge-medium/src/data/localDbStorage.js\":\"3061d2e23f3527f5\",\"/knowledge-medium/src/data/localDbVfs.js\":\"ec78ac3c3714d5da\",\"/knowledge-medium/src/data/localSchema.js\":\"75299e2c27036bdf\",\"/knowledge-medium/src/data/maintenance.js\":\"b099602a085c7625\",\"/knowledge-medium/src/data/mergeProperties.js\":\"c8828d6f13dda58f\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"f33450b2faef0cfa\",\"/knowledge-medium/src/data/migrationsPage.js\":\"cb0ca002cbc1fb62\",\"/knowledge-medium/src/data/mutators.js\":\"509f54f8aa4ac0e0\",\"/knowledge-medium/src/data/orderKey.js\":\"6d7df1e7f0d4c87e\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"a940384524776456\",\"/knowledge-medium/src/data/outlineSurface.js\":\"4411fd0c01e97b31\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"31427195dd55a6c5\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"b11582333ef4d87a\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"c853eb0f704c8fb9\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"b93a04828db2c537\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"de6cfdae9bde24f8\",\"/knowledge-medium/src/data/properties.js\":\"b6b5880ef682a4ea\",\"/knowledge-medium/src/data/propertiesPage.js\":\"00fe5b6dc51743db\",\"/knowledge-medium/src/data/propertyChildren.js\":\"8f7183c99c4def1b\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"1c89b36edb9b6eff\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"1c81c9146318a9d7\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"4c484aa3bf191815\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"74e8d7a9a9754e01\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"10fa3b5a2862f7b9\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"33c1c3540b1348ed\",\"/knowledge-medium/src/data/propertySeeds.js\":\"ca50dcae91d53602\",\"/knowledge-medium/src/data/recentsPage.js\":\"80048d30ce4140f0\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"7d22b6dc2c636d80\",\"/knowledge-medium/src/data/referenceBlock.js\":\"f10b1e081766aa2a\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"d1e675a327c9e1da\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"4f230f54ffa07974\",\"/knowledge-medium/src/data/repo.js\":\"90e35633b5471257\",\"/knowledge-medium/src/data/repoProvider.js\":\"5a00476eb4f877c1\",\"/knowledge-medium/src/data/rowProperty.js\":\"22152b51ae2eefa8\",\"/knowledge-medium/src/data/searchFilter.js\":\"028e5372f4e65494\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"455e7047bfcdc10c\",\"/knowledge-medium/src/data/stateBlocks.js\":\"e36bfc547acf6264\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"4a3261f5cfc28079\",\"/knowledge-medium/src/data/structuralInsert.js\":\"1328670d13a89648\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"926577e14cbc0eff\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"631602df1b6cb3da\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"8409cc079821b3cd\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"6806fb211ac5976a\",\"/knowledge-medium/src/data/targets.js\":\"d4b56ea05256db15\",\"/knowledge-medium/src/data/typeColors.js\":\"fcaabecd3d1b59c9\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"ba1cec4c79fc5aef\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"af06e6c7579e80e0\",\"/knowledge-medium/src/data/typeExtraction.js\":\"80658d0c28f3eb1d\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"646ceb2b68e5b9a1\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"5067714e2bc5fefb\",\"/knowledge-medium/src/data/typeSeeds.js\":\"bedd170d7560ea2a\",\"/knowledge-medium/src/data/typeTagger.js\":\"324bf6bf26b68a11\",\"/knowledge-medium/src/data/typedRecords.js\":\"13bd72b339cc02fb\",\"/knowledge-medium/src/data/typesPage.js\":\"74fd1dc3f672f75a\",\"/knowledge-medium/src/data/userPrefs.js\":\"c2a083bfc9f3fa79\",\"/knowledge-medium/src/data/userSchemasService.js\":\"0171afb4cc3e0001\",\"/knowledge-medium/src/data/userTypesService.js\":\"9474af28d8406c79\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"4dbecf7b2ecb89ae\",\"/knowledge-medium/src/data/visibleChildren.js\":\"33b82f473d7ddfba\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"e92c7ebe36ce52ae\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"a73cdf52516044e4\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"cbc479fbb0e6d0c4\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"55b5214758a78196\",\"/knowledge-medium/src/data/workspaces.js\":\"3b0711582277c46d\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"ed19bca9b8f39787\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"a88c1f12f1a5abad\",\"/knowledge-medium/src/editor/atTrigger.js\":\"347153d920adfc48\",\"/knowledge-medium/src/editor/autocomplete.js\":\"1e9bb5d2f07275e1\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"81cc95eaa8c6c74a\",\"/knowledge-medium/src/editor/contentFlush.js\":\"8a51e219f8f23dad\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"a4cddca0fb8ca1f4\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"2d0055df85bc062d\",\"/knowledge-medium/src/editor/insertImage.js\":\"534588f6282ac6a7\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"068d71d35b42c837\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"1244259212345763\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"01f4a276ea970a17\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"3a4945aeb3bec549\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"3c7d1a947199e3e9\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"25b7ba96c7afa7e6\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"77d0e648246e24ca\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"ff0d62e253c96309\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"a71e4bd576eaa2e3\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"0e0be27126516c06\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"b0fd6b6d823218a6\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"950c0b7f3df34608\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"49255f076d372364\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"86a8faed64bf7b02\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"f9a42e713e3edd64\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"5ca5e12915a3ce0b\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"8fd1c5345666b910\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"095e561815ee9d89\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"78ae6b4f71aa080e\",\"/knowledge-medium/src/extensions/core.js\":\"3482e1e7f63d9a01\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"e52ca3abb96b85c4\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"4bac23abe2d3283b\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"eb9d0a00edd88792\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"267457160e673b30\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"b1939c86f77b65ac\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"1efde661e7b46124\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"7d38b7a9acd76cac\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"05ce95d81b972cff\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"954c6b946d884fb9\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"bfd48f6268c55996\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"ee9aa0afd0e202ee\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"57cfa8b2e7f23050\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"c8ec2e9ed8a1c2af\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"826f4a50f39de4be\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"f25b4fbb9d1532ae\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"fbc447ea76d527a0\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"387ff1455b36548a\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"0b12399821540295\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"b64314f5a6a914f7\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"ea8b66f37f87d424\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"688125cb426cb871\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"64bd3573bf0815ab\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"bb13cdf49de9ea07\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"f113950cec23eb81\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"061633c137236bd3\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"6b8851c423bda6d6\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"49564c268516354d\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"b1071eed90bd752e\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"40cf142f50afac9b\",\"/knowledge-medium/src/facets/facet.js\":\"f4842deb25de721b\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"70512296493d0954\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"021c026671beb0c5\",\"/knowledge-medium/src/facets/togglable.js\":\"21d00bf01b890ac2\",\"/knowledge-medium/src/facets/variantFacet.js\":\"e2d49d2850477366\",\"/knowledge-medium/src/facets/verbFacet.js\":\"8eb08c4589fcb095\",\"/knowledge-medium/src/hooks/block.js\":\"8e3e3cd122f278c1\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"b69c5eb78373edbd\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"8f7bfcf1191639c0\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"28c6aa5c76d40b30\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"8c3ed67b94e65c77\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"fdf0d8134367884a\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"0d1ddca3f2197e55\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"5aba3dadeb777004\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"b5678a24a42f0fc6\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"2c9a4aba28752ff2\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"c169ee04f87c66e7\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"567eed98172c111e\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"325fa41e0f77b6ef\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"cfb51f9d2c7379b6\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"02d1909d207d80a4\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"342b56fdcbe3c616\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"a9feb9db31f6f5ac\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"6cbe8dca68ff643d\",\"/knowledge-medium/src/lib/utils.js\":\"2575100749db65a1\",\"/knowledge-medium/src/main.js\":\"1eb536ce8e269026\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"367c5909fe6cd08e\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"c6d9ef87e85a93be\",\"/knowledge-medium/src/markdown/context.js\":\"bd6e83b6f6f23a34\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"86454bbe326fd4f4\",\"/knowledge-medium/src/markdown/extensions.js\":\"cc19655d82379c69\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"b5224e9f4e0cccb2\",\"/knowledge-medium/src/minimal-editor.js\":\"433707818b9be03e\",\"/knowledge-medium/src/paste/armedCut.js\":\"184322b230780437\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"aff6316403103afb\",\"/knowledge-medium/src/paste/clipboard.js\":\"91d8be28694aabf1\",\"/knowledge-medium/src/paste/decision.js\":\"caafeddd7d941ceb\",\"/knowledge-medium/src/paste/operations.js\":\"b9c91b1322a8da28\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"03df1995f21daa5f\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"b74f5909104b379e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"5662927121a61da7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"7d5056079b97eb00\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"d71ad637193a9879\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"43f8a75d9f973b17\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"1a3987fd4c17fd7d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"bca3f2c6d27304ac\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"832db43eebf039b6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"c8774f82a53e1d43\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e17a9c6a6069c867\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"d39f0217e0057e8d\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d956e1cf069b1f6c\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"6bc2c8954f48358c\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"8a6ee547ba2add07\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"e1512bda73472f5b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"a457ee48a4e2019f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"63b4d9f45e6194f1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"c83f16ba11b38115\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"7cad31ba24e0f5ce\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"8df741bc0870918e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"89f900893b76ed94\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"c907f149274679f9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"797238a59018f6c9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"e7e5fd0978856cde\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"6af08865ab9e4de2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"9a272a17dc6a4ddf\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"5c55afa0d8dbe314\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"dadc2d0a3dbeccc1\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"e2d13c42e980586f\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"843e1035829160bb\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"9349b435fcd51d71\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"72858667718ab273\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"a4953e7ac9a297cc\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"d2945d74600e3e43\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"b0c35e08d49e69f9\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"b8c6eafd5145e650\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"222e435d3e9b7597\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"2344308a22927899\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"2c037c7dbd48bba9\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"ec1ccd28fd2984d6\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"29a71152c82a9f5a\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"6d514c17d51e158a\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"69dcc0a638f4fb2f\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"6a551c00f48c54e6\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"75ee1bc7052fa6b0\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"2abb535203d64bd5\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"b2ea93f93a483faf\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"faca31e44a3304bf\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"0784a23cae11a59f\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"d510caa147e2dee1\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"590f9a4aae3a317f\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"e683dd09b44fd558\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"d19c92258d2e6109\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"d403fc3e85c996e1\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"4e160a5c5d7f65d1\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"67185b9e2aa754a4\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"d2339603a59ca9ff\",\"/knowledge-medium/src/plugins/alias/index.js\":\"42a2812961d2e69e\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"7a79c7d6541ed217\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"78bde483ecfe7c94\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"24d5338ee045cf10\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"7d5d6c5108e00365\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"8ed4e46043405773\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"2788ba2c7f398847\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"ef3c459643e85e28\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"2cf5ce5e08c998f1\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"7de7b6368716fe61\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"2f8bc9a49e05cdf7\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"68c62d2bf29307df\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"f5f2d44fae326ec0\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"3ddc83bd88eb810f\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"ef28888139ff2a45\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"dcaa6fc92adbcd61\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"aedf0a7a0ba6c722\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"3a892218e61ee2cc\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"34aa4a69b3c3f1b8\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"958ce2cb0bc3087b\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"7f45f8ec0d606752\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"11e2dbda18c92639\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"72ceca7ab4c21876\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"86aedef824a9ac60\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"5ddc0c0a870c6a06\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"cdbb2cf0305582f7\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"88d12f3cbfd8cc4a\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"2a7c106f11d2ed21\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"45b9dfa82e045e9c\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"7fff47c0b5e52636\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"5f330f15b160ef37\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"b9a0ec55ec8ff174\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"a28ea7da6b731742\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"cd4b58d450d0c4bd\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"2cebe18e5b341f45\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"549bd866803f4122\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"fa3e20415b067b4d\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"bd4cf62e4df5e906\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"9af9ad390622a18d\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"fe85ab74f16b793d\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"c5b8a206501a241d\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"e91a0722596d17e6\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"da42b216045bca75\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"91b51929d5456d93\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"c2138f3ac35bbdc5\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"32796deba2bcb7f7\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"fd1e12b042afc86e\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"fa8312fcb12429b2\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"36841d059959e993\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"0d3ea8922dc18b99\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"33ebd670d46eaa17\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"d76fbb9822a07151\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"4d85c00994fd3010\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"e259b2b0772893d6\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"17f9edfa4880d7cf\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"d947c6133209816f\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"c94dc5f161cf7a30\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"f4f961c86e1e87bf\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"fcea9418d9a1378b\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"d5b3c76c7dffcf2b\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"9d965eaa8f6b4f52\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"9122db5402cb3350\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"a327185c62fd17ae\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"3187f55d2954f9fd\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"41b428c7775985e8\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"56393ffe2ef62f31\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"cebbc16d8bfa5ae2\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"b8ae4016db0a46b9\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"527c02fc0cefd5ee\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"abc05686bd6f5145\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"849277ed84f98515\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"9eed2b2bde11bb80\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"3f90b0b5c095bd82\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"12ac786d3e3e29b2\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"44beb56f62d48b09\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"ea8511bc1b45e778\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"1f42db6c8acfb35a\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"8d241de2c9f2a911\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"1507f44bcf9e2275\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"5e2a50eeb34ea153\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"f2e4c542bb8f27b2\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"ab5cbfd24d6b65af\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"ca9ebd60a0422990\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"8a5e6cb8288a0440\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"7db8e8b82bc578ba\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"177ff404b517a76e\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"fd4146a4dc03ed29\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"a0b8f662d655a986\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"965257292d4f5797\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"885cf7616ae9ebd7\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"37625503fca8226f\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"a55e3a1400cafc09\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"8347a612b6c238d1\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"ee29a6c8b99eebe1\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"ad96cbda3480ba1b\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"da4b952e2d6744a2\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"cd8e8a6d59acac7c\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"1b89ff042f7efe13\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"13baa44d094004c3\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"5aa81971ec3b551b\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"4acbc452eb6cce6f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"551437c0ab6e6267\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"accff4b53710c532\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"a289b5568e5d28bd\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"7ed0ed57b4646bb4\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"c237052f31f62113\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ac1409e93cc1c18b\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"0254f1d5ff932e47\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"d3a123dcfa88be95\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"f9b4cc476634f144\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"3c1d4ca755d58599\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"91b1e82a27db5511\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"f33b5da1ad6ee670\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"9412a641655147bf\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"1a49a44b610d3aee\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"c43d3869aae9ce0c\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"977d1b08361e5f98\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"c2a88153856ccb86\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"f93047a8a3bfaf32\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"2e9ffbe3b08f9f1e\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"1bf15fe3afdb090f\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"3924add702b8cd21\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"b27be7ca6a74b2fa\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"bf2bdf1115f0594d\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"f574ef6953648a44\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"d15b14335850c48a\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"cf14cea6406279e0\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"53dd78807614311b\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"ae874adb962a25bf\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"bd63638672fa5c83\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"1936e889c8423f69\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"721a99b88d56e6d9\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"ea84368f0801fdc1\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"be133f5440be8407\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"146bf3bd731b154a\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"606fa6a95b5f0c04\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"0294b2d6b9c81426\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"fbcc6f65880ec67c\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"e71224bbf2717d14\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"cec9ee070d6d5bef\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"43283846c3cf9482\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"2423533864ba1fd2\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"5abb652f7ad37684\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"af427af50385d867\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"65091c8b48ae61d8\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"cbf19b0acb0aed08\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"b670025305f53b44\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"a005d65dd0ad548d\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"80ba4820556b3aac\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"ca50cd16ce335564\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"5dec931da574372a\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"41f658b9d26e943d\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"10199117282ed833\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"6ba62eeceea4997a\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"415b2c92b21f3c8d\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"db331aede4ec7fbf\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"6404a327df746b87\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"f4d4431190f1b564\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"306eb064d73a5605\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"88d00b41d08e4c08\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"1e30f9b3e2dfeff0\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"7d548e9463124fc6\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"00be7917e33efd8a\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"ca255454a55b6c11\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"84560579ce5ac614\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"ff42507e5734ffd3\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"bcd50fe626ecd561\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"27823a1e5cadecb3\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"9d6aee1cd0cbc98f\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"7c1924bd56ad178f\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"1f1d0146be7c144e\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"f9a17305934ac473\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"5c08c2867c81b67f\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"a1360061196eed3f\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"2ae72ca2febdc60c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"474cb35d708ffaf6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"9873f2f595e9de23\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"236599fefecc8bce\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"490e08771acbde93\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"f9f1b336d97fdf57\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"aa175dd6ab167c61\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"a0f41523d429d316\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"7d758c27ef6f5ba6\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"4713c42faff0b75b\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"e852be4ac09c50bb\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"8f45f266ca45c78b\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"58c4cd74d71051df\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"0918e697c7ebf9f4\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"18dcb73f48be8faf\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"c8bddb1451d741d6\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"87ec99726a754934\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"d932d7d85879ddce\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"0739144fb715eed8\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"371542bb7eb80a95\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"bfe385fee5267e7d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"05657ccb5aa52720\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"1ebf7c3c9339efdc\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"e866aadd133b4cbd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"aab26066dd6ea447\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"c87b301c68f86f3e\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"9dc211a159b0280e\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"328c42502e0ec9b0\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"58b52aeb57a76ac9\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"fd9cd73a9827d8d9\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"3a0f1f5ecb58ddae\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"e3e8394dac469599\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"991fbba4b4b71021\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"8d44953fc5d47816\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"9141254469cf666a\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"64c6272b35df38a8\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"0d6863e9b041cdc1\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"e7db01edd5ec4dfe\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"71c8e90394e0bc4c\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"83ec7bf8d0bedab5\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"3d587e208d8a42f5\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"91386ff4aa51f584\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"47b9bfe593a5a0ba\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"775ae617d4e30b9c\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"83d0331753557ebd\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"e48ea86f2c5492f6\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"2b6fd01363fb8fb1\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"96a0c8b6655e0b31\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"d5f4079d4e18d0db\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"ae1186d0b0b38f2c\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"71855fedba0d4925\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"3b6b16dc1a0c16fc\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"ce32f00d836501aa\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"878516902cf157e9\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b5565dbd3a4bf941\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"eccfdf3490e05aa1\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"83fa6f8ad30eb269\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"b2e12e475219a4b6\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"62e6e53001d04565\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"8f76639f4264e4df\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"48aa379c3803e90e\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"f008c63c0df0245d\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"8b2db40aa774d327\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"1f66c8a26e7e59ab\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"125858c76085f360\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"5be15e5c94265ce2\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"d3b3021838484769\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"d76f558b57b6c790\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"8992f3b6258ff467\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"7609f1d696ec48b8\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"6949d9c20200bc7c\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"6c8f4fae4f0dae7e\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"a6192b64ded4cda5\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"8b71f5d5b33ea81f\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"f39d1531cce18e30\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"1b02a9219c146551\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"6bbdf04e3d7186d0\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"12a4e2a126462b6e\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"327fd6239055aa8f\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"a6fb24a46ef4bfa7\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"f2ac7f773ff1e7ed\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"1c927dbc2eb2d16a\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"d73cbe8d4309a7c4\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"98bdb64436bf09ca\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"3cbdd46e3215b5a3\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"224738e52d8369c0\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"efb1f75b56541484\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"402fd4eace50f143\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"6e99447935a9a75c\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"816f613a5529f087\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"27abb6b3c9baccb6\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"1e9bf0da63a58edc\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"5b892587c573d52a\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"1f8a8809c13c7849\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"f895e167475d83c7\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"2061adb045841062\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"9fdf8d6ebb4b59a7\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"76faf5b178b05682\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"0b85729d40565c94\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"9706acbc54a2784c\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"dd14a458ef0c8185\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"60cb0cad039f84cd\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"9ae43c20810fe264\",\"/knowledge-medium/src/plugins/geo/index.js\":\"cfae31aa0e951abd\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"2f04f36a4dfef382\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"a991a2a097c98d1a\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"06c9beafab764012\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"3ee2fc055c4f8d41\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"f2df269dd7dc3b9a\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"1cc62dd43bd9d95a\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"cb1508a673806127\",\"/knowledge-medium/src/plugins/geo/query.js\":\"e8dc20d240cb9cc6\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"94c822b69f5e5737\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"b1509506142e29a8\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"7126641aeccded87\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"d2cb9c73bcc9dada\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"848bd40043c69401\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"ce6ecc44e1ca215f\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"ff3385e172c01f06\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"ec1c1934977489e0\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"f3689cead71298ba\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"2185c8db7c136858\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"8d072edb876b15d8\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"fb6984b0fd8ab4fd\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"4a649b2890253a62\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"eb9c9b5b69b2b997\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"24014b8431525759\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"8a4d588a41895bde\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"dd49b4975650384f\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"81b398b4296d432c\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"d68eaab9fc7e077f\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"71ba296ec3d04443\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"8344377d734c9a09\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"3f7c43af9b7c8122\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"97974a21032fd17e\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"61593acd27636a7a\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"423e2b791cea8faf\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"0587de0ecf15a2c6\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"56713c06ffd87757\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"92c4ab34dee5871c\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"0c3370c92a9aaf18\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"3914d82a7a990fc1\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"bbb763e4e18d671a\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"1acfde7a43ee7d08\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"dd7f3f117463c0a3\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"1ed1f6a2dcb3fc7d\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"b039dd56d70e5846\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"f93ebac2f130548c\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"af079dad44af96a1\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"cef291a3cb9b2419\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"ca1e46bedddd763e\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"d3381ea831834a5e\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"ccb873d24db74371\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"1cecab10f8723126\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"f8e39b32b7911fac\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"1533699da2b13fac\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"9020a1a35612f1e7\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"b0d3633375200aab\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"352b0dd6c7ef17f8\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"e8b915be6a8f3f47\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"d5887e89c3a8bf33\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"78e17ffd70bff6b9\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"53240eda3e1d4c7a\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"fc25c3194f09023e\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"7e9a8e5dd41d84c1\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"16b037a7c8275abb\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"90269c25c7ce07f8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"b0baf2c3e2b92637\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"28d7d8689ae85b37\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"d5cad203bae1a3c3\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"b459c466d8f69840\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"4de50911ac6556c0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"6cdee46e80c12b14\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"8d04b615cb9a83f5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"513cba9fa9b9c3ef\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"363ff12820dbdf5e\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"db627625a1a5da6e\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"9d0fda24f4add9a0\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"ad13942d125cf7b7\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"6df88d87aafb5f12\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"2bca48c0f806d6bd\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"76130c1983db78ae\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"076a167c53abef27\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"169e00894050ab3d\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"b74ccd17bb082f26\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"f5443740792e3a84\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"382653a4396b0ac2\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"d11edb4ce718b153\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"920e91a284250566\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"4f51d6fbe22a7f2a\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"58be3eecdb62dc6b\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"885fc05cdcaa4963\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"f9c6987eea695836\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"e62d7075b65ec240\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"f4ce72ab16aeec10\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"8d772eeb730f912a\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"bb8326db70519b8f\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"97674ce6d0458455\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"c0a648cde503cf43\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"bfc1fa5de63d5eed\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"7e6875c9dfbc1bdc\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"1ff730d69628a4f7\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"d8228ff9ea0ddee0\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"f4c32847ff0e4106\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"c6b42bdc0d2e24fb\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"db22c8cc5a0cd71a\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"535a1fc75b4b6c1c\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"cf48af435f4f58ea\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"facb9834896ebb81\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"ed7326a47738c6f5\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"0897fa36d31064ec\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"ae750b50552532fb\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"16b2c10c83a36479\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"5e1090e53fe1a248\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"a89c76efa8308986\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"6751e03cf8e44505\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"e5d9859403bfba9b\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"083345287c61efdb\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"e7a9c97df29966b7\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"a240596d30fdf204\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"c8f6d307fd3a409b\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"9d7748488f9a44f8\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"b9d41289b5a535e2\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"8be29deb0a2df448\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"98091809586a314c\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"e17a7e01d4b84c21\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"3a9551114ee581af\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"23d6a9dffa0a9978\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"32624199f7674d33\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"832e88d9108cfe08\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"bad1e921491c61af\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"5588c912482aeadb\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"7d8ef07631c230dc\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"9e1b4764a9ae522b\",\"/knowledge-medium/src/plugins/recents/index.js\":\"0107b68deea72a7b\",\"/knowledge-medium/src/plugins/recents/target.js\":\"6aff2e10b1dbbdd8\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"beb2187a18dc3bd9\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"c6ede21a1e52a99d\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"53593c739dd52ffa\",\"/knowledge-medium/src/plugins/references/index.js\":\"4ac1b33bc3a10546\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"05e0a0181f2ec59d\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"886d23540fa1f277\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"91b54fd704853869\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"ac3015458f8f1c0c\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"ca3481d99e9e2dd2\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"70fb0421221a7893\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"ab08010db8084da9\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"bef95cbbd5187a69\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"0c11eb11a38e65cb\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"7984376c03efaa93\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"2dc44297c8d9784f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"4f00ca1d39c8e307\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"b6c11954efdfeaf9\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"d2e65531440ce137\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"909da1fe182fe1e7\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"ad440f8bab52f792\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"0e4812ee33f8775f\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"eee5592ee07d5d41\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"906694ab7bc8cc89\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"398d4a853d06fc08\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"34a3aac5e70bc76e\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"2ffa9e1a790c1187\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"b17e57d27e2b5c5d\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"87fd93dee4dc73c1\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"ff3da12de7fca4af\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"612cb095c8b604c3\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"d2df720a01c3eda7\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"b8e00c8f933a0a95\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"5c4194a568348985\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"683d9a6beb53bbbb\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"3015d94f83519c07\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"0dab858f8d4e4666\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"6dcfc6ba2bb0f315\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"4581eb587433b195\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"dee686935b9c2e3f\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"db3070eed8c3577f\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"7a6dccb3fca67b48\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"cece8bc908fe417c\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"af37a8b54f07390f\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"58bbd6ce2cca608e\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"feb6ed94963d54f3\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"5b8287517d356f34\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"d9b5116e7f7f6037\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"5c43420826721831\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"3e2be8686d15583f\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"b3b35b006df03fe3\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"d21bc54bf5c5136c\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"ced9dec1bd69300c\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"afb047c840658c4b\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"de565967fc6a057b\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"ebe73571028ee782\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"f101d854dbe67e1b\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"accb5fa6d4f1ab75\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"90fba9d0a971d76e\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"47de52ee0d3e6c93\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"de38d99b02c52e35\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"86066a1be0849494\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"aa5e24f36055e7b2\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"39ab3b244588d325\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f3d88beb5945ddfe\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"64a7285a63fe5527\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"4d01d97ab0a43c2c\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"628625b5154ba323\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"968a79df981b324d\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"d5b8d14e97345e6b\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"cda33d43a5c63774\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"98b896c846060226\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"4101f95cc5522b9d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"7f69494bf1a05b9e\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c2c1de7252d6deea\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a7c580136ba6535a\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"e7b82a85c7dd074a\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"e6653c53d37c5774\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"1d9da8ba388f7423\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"11f9b945df5b31f9\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"05d693ce082fe78c\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"e1cf8b1701637ba6\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"12244354858f4e4e\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"5d7d289fd58882c1\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"3b7d388ae8182b98\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"2e0165dfca966f12\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"d1f63be936c20541\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"f80efc5b796e6534\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"1b3af16f83d9fb08\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"551964d196ab6404\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"03bb5232bbc60b33\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"a47e09f46e03214b\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"b8fa082f7e4c3391\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"6afdb2ec917b4f96\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"a2b8f1116a6c546d\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"a2042d05b96a3947\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"ef57a4d4b7835c30\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"929e6916228ff77e\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"f0f815ec3ea710ef\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"4cecb6c3daa3ddf2\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"e48dee450e2a98bc\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"c1269bf305470778\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"02f4f800a7e227fb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"f914833fc3a78632\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"a8bfece5dd98b10d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"04d22e1c2b74e27e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"e8e80e1c8488b477\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"d996ab20a65308c0\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"a3222f0bf33ed25e\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"aad35e0906597c6d\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"c480964b7669be3c\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"b51abca273f44e2a\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"2e471ef41a298f4f\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"2a312665c959e228\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"b1d4c9dc91b73535\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"e7844724664cebaf\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"12211c51ca090347\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"fefb022a9830d71e\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"2ccaa158d422fc01\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"17cd0e839d636f69\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"b2adb2f0d3e929ee\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"b37532d41405dfca\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"537086f62b9acb95\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"c9f275aed07889a7\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"c096971e340347a7\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"8d835997036527c2\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"471986d1c015a1f6\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"6bb0760524a7e787\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"6466f328dd6304db\",\"/knowledge-medium/src/plugins/tables/index.js\":\"5b072f1c4fb3dbd4\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"f2b2ece835afdca2\",\"/knowledge-medium/src/plugins/tables/model.js\":\"4e7101b4dd17c4ee\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"7095badb0fd15a9d\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"c333c5c1be3df908\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"03e59507435838cc\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"aa72d895ddf2b16d\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"91791b9daf8acdb7\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"5dafd97164bc3edb\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"277d619de1c253db\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"bc80cfe7ae60ea6c\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"22733e96c395a79a\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"399015ee921a10b5\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"045e568dc7efe844\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"86d0667060eaa326\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"6bfa6571c2aa3a31\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"3f6beac72d94c3ca\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"6d9fb62bf1574a98\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"c7e4b6fbfa868028\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"822e4a7a2da8d1a3\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"e63b83158c95290a\",\"/knowledge-medium/src/plugins/todo/index.js\":\"39c52e5e9a1c99c0\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"30d4168278c3da50\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"f8dee4eb241e7733\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"66cc8b13b9fc0279\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"64b156a653327a27\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"32dbaca7f20703d7\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"9eb327604bb78bd9\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"88539a4d0a4fae1d\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"5d5bd8a1d215698e\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"4b91eb15f50be3ae\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"048fcd21d43b6c6e\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"2e3063a6332e2c44\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"a3a15ff68d5cddd8\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"4ee4f137f154b811\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"06bac7bd434d57ff\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"fd18ee97b0e6ef18\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"5cc06e20d008d169\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"af1226c5069e6176\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"9c8ab4f4f06f680e\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"c9e23f7796d2cf7d\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"f5e70d8134874877\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"fc09d8ce1768a1eb\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"ea2be1449163a670\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"3d2f5d5fd3cd9c26\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"cbb7cb919053d4a7\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"b2e16043c0ed735d\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"812c89b0dad7e271\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"43d7a37cccb46050\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"19f198a49686e19f\",\"/knowledge-medium/src/registerServiceWorker.js\":\"911e849820df7a3a\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"5fdd4f084c0f69e2\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"b554d42528986fff\",\"/knowledge-medium/src/services/authStorage.js\":\"ae1958aaf6484d24\",\"/knowledge-medium/src/services/powersync.js\":\"cc08e5c1b4d5c773\",\"/knowledge-medium/src/services/supabase.js\":\"26fbd94aff2f946d\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"2fec3a92b54d1ae2\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"04b9f7c3e9a2ad3d\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"6e07c274e9dbff0a\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"95dbbcb807e9faa5\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"6a693829560b9c60\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"5849649ab0fec566\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"672a51a5054bf5fb\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"0e95e8fa10604824\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"f33681210bd5569f\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"5f429250b425ee2a\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"da05456b4923dee0\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"60602972726ca8b4\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"9e20a5eadc125c6b\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"2edc618c80591bf6\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"1da9213e883c26eb\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"1da3c4c3719e94ce\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"e6db675194180d64\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"d4e409133b80c3df\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"1e1f66ed6df8d094\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"e0a0f93f7ddfd9a6\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"2ec78e23c6d97ae6\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"d0524e8fc9817588\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"fdeb5d00ecf4af6f\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"1e858ddad02a1ece\",\"/knowledge-medium/src/shortcuts/types.js\":\"bf7a924e5df5cd5a\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"0d4881b1c13f1ab4\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"c73d99c814621794\",\"/knowledge-medium/src/shortcuts/utils.js\":\"6a8eb53493be5310\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"f14c907af7ed2b29\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"76b7850b884404ca\",\"/knowledge-medium/src/sync/byteTransform.js\":\"9103102b08bd89ae\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"138f777061f1453e\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"41465529ff9a5f5a\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"31686c432228e7d1\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"4e10a3b27e778410\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"16dec407af15af0b\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"4885970861946835\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"ab3be99c703c58f7\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"2c162c4fc99fadef\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"b2820f27250e564a\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"7fd2422b9b2dcf31\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"4f944f36b47cbc99\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"3f5e5f3eda97dcb1\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"78f33a22661b9f67\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"71722a9886321434\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"5988139d1281b694\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"933ae02b1267eb51\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"0b65fe021e22c23b\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"08421236dbaeea91\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"38a0132f47fbba25\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"7561ff92da945482\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"05aed76511c3a2a5\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"df4c88f11828ffd1\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"f514eff8f3b5e661\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"817c3b442be66da2\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"fb98e67e0348dde2\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"d92c856745a54a54\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"289d54e8a0ad190b\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"4831fcf1095f2467\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"51e32c4c11802387\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"b7b86af4259f147f\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"cb0706b99941da58\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"16ea57e55301fecf\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"a34a00aa8607fa4d\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"edf1d7e971a0a408\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"9c30b3ef41b4a27d\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"fa42f598a89e9f7f\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"e0f9dedf1d2f4868\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"20e076bb853b3078\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"09df37450cbf9c65\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"54338cf2dd78a806\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"cbdc1722ee9c45a5\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"1dcb63bd89534a88\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"aadb152dee795282\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"638065921aeabffc\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"db41cde498af3044\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"d42e79429eee5b33\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"25d81d281670b65b\",\"/knowledge-medium/src/sync/transform.js\":\"1fd918b392c5e237\",\"/knowledge-medium/src/themeBootDefaults.js\":\"9a2bd784d554906b\",\"/knowledge-medium/src/types.js\":\"846fad102f0fd916\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"103809a4c749c89b\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"481ccf7849213ac9\",\"/knowledge-medium/src/utils/array.js\":\"a10b9579354420fb\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"99c123af220d4157\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"a47dfeb3edcd1fba\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"1909eaa121b62a50\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"1c95c14b5904a306\",\"/knowledge-medium/src/utils/callbackSet.js\":\"4dc59d55deb19cb5\",\"/knowledge-medium/src/utils/clientId.js\":\"c628a1fc8fb16b32\",\"/knowledge-medium/src/utils/codemirror.js\":\"ea3d9fed1fa14687\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"95c57955ba24e85c\",\"/knowledge-medium/src/utils/copy.js\":\"a7a25e7eead3f693\",\"/knowledge-medium/src/utils/dailyPage.js\":\"1e05357b8bec2d14\",\"/knowledge-medium/src/utils/dbForensics.js\":\"4b53ae42d3fa189f\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"b341da524ab4d37d\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"f358823d03216410\",\"/knowledge-medium/src/utils/dialogs.js\":\"31fb496019c837e1\",\"/knowledge-medium/src/utils/dom.js\":\"6d978ebfd0805ee8\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"97c7b02f53c33f62\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"60dfcdd5e27388c9\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"c2392926ff0781e2\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"d3e76e3ca0843aa7\",\"/knowledge-medium/src/utils/flipSlide.js\":\"04b34cad192ac77c\",\"/knowledge-medium/src/utils/fnv1a.js\":\"1444a4be806f84b5\",\"/knowledge-medium/src/utils/formatBytes.js\":\"1d3c120de05096e7\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"f9dd8c883d88af63\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"b7371a5899083c11\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"88acfa9d4e187ead\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"bebfe9024aecc0dd\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"bb53f181efd8d2ea\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"098440de4367f224\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"860b41bb78980eb9\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"e70650ed1ed3035d\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"757fbb90111aa6ba\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"2b7d38de6bb1ee08\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"bb5d3cd896a6e5fa\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"e1f170e4b35da658\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"aac76e8dc23ef783\",\"/knowledge-medium/src/utils/markdownParser.js\":\"6c9f73bb13570775\",\"/knowledge-medium/src/utils/memoize.js\":\"a6b5ed637bf52b10\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"72f940f7455721cc\",\"/knowledge-medium/src/utils/nameList.js\":\"acf9c47349432102\",\"/knowledge-medium/src/utils/navigation.js\":\"066176e1dbc7d57e\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"1fc66161ef55f612\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"f18c3dc313d0d747\",\"/knowledge-medium/src/utils/panelClearance.js\":\"7972e6e1be46b271\",\"/knowledge-medium/src/utils/panelHistory.js\":\"c11f2d0ae8dcf6aa\",\"/knowledge-medium/src/utils/panelLanes.js\":\"3cc99f79406081bf\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"ed27efb4b8e4c107\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"630025164636aa87\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"ef6e4bb2f231bf9a\",\"/knowledge-medium/src/utils/platform.js\":\"949a2eda7123cd00\",\"/knowledge-medium/src/utils/pluralize.js\":\"e1186526967c2e65\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"0fd3f62d9be9c085\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"dc06611de3059bac\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"ce5563306e9638ed\",\"/knowledge-medium/src/utils/react.js\":\"4c62e656ec9bc3a7\",\"/knowledge-medium/src/utils/relativeDate.js\":\"7a30ed1a5b89ce77\",\"/knowledge-medium/src/utils/relativeTime.js\":\"5d3b798f388c7590\",\"/knowledge-medium/src/utils/renderScope.js\":\"4bb67e2126affb2a\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"97c8df06dc612ba8\",\"/knowledge-medium/src/utils/routing.js\":\"c5fef3e1ecac7c92\",\"/knowledge-medium/src/utils/safeMode.js\":\"3c2f778f1a0b0aa1\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"51edcd7e2388054d\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"d4c62fd609dc74f0\",\"/knowledge-medium/src/utils/selection.js\":\"fa7459ae367febff\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"65fb6bdbdd264496\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"072af09dcae449f3\",\"/knowledge-medium/src/utils/state.js\":\"157de4f695bef9b2\",\"/knowledge-medium/src/utils/string.js\":\"7b6ffe9a274c845c\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"2556a72beebfd83e\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"97a26f6b7ef51dba\",\"/knowledge-medium/src/utils/toast.js\":\"bb3c4f1f64b9f2da\",\"/knowledge-medium/src/utils/toggleStore.js\":\"e8155681c956f79d\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"8737dd18a80d33ed\",\"/knowledge-medium/src/utils/userActivity.js\":\"4705a8a92a5b9afc\",\"/knowledge-medium/src/utils/viewTransition.js\":\"1141abbdaafd30ba\",\"/knowledge-medium/src/utils/viewport.js\":\"273e675eefd660b3\",\"/knowledge-medium/src/utils/webLock.js\":\"76f4dcb182c1fdd7\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"0bfa606049fd6733\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"46266f0c8002001c\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"868874350bf4c804\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"e89c24abc68565c4\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"9172dbf77be0ed3f\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"ca4d626dbe2f592e\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"c9629c8c6c4bbd50\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"9170c888b9b77400\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"a5a2939be10655a0\",\"/knowledge-medium/src/vendor/react-dom.js\":\"ab96d26dc6c3f206\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"5b402d347c2e50d1\",\"/knowledge-medium/src/vendor/react.js\":\"e8ff7f08914448e4\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

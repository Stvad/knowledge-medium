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
		buildId: "70277eaf3a08-94391204",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"e4853805ae6d1418\",\"/knowledge-medium/index.html\":\"e4853805ae6d1418\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"aecd838431901431\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-B2mL90I8.js\":\"844339ac1514bfcb\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"073f2c0b56a71b20\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Dj2bbSSz.js\":\"881cbc9bb8378020\",\"/knowledge-medium/chunks/FacadeVFS-DqvEJEiI.js\":\"3c64f3cd5fe19c6b\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-bEX8HcER.js\":\"a6d973a9fe86851d\",\"/knowledge-medium/chunks/MemoryVFS-PJLsmfox.js\":\"b23c4e0e1758be0e\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DgVkYSde.js\":\"022cf0ca1bcfea71\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-WS-ZR5G0.js\":\"ad3d3ec1be2731ac\",\"/knowledge-medium/chunks/Preview-BtbQvtqr.js\":\"060911ec657366b9\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-b4rxQxOW.js\":\"531e844ccc7d5ea7\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-BfuB7liv.js\":\"86fbba6244cab49f\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-CeRcy2Hx.js\":\"0293f49ac155d6b2\",\"/knowledge-medium/chunks/freezeExtensionImports-DQJi6V4z.js\":\"1908ae2e563122d9\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-6QgD9T1G.js\":\"7d7a8672d146accf\",\"/knowledge-medium/chunks/react-B3UoXYp9.js\":\"e64a9ea22d135493\",\"/knowledge-medium/chunks/react-BcsgtgQ5.js\":\"e6066d2df541aea2\",\"/knowledge-medium/chunks/react-BeSIVKS_.js\":\"8f13092352b8c991\",\"/knowledge-medium/chunks/react-BmYrpR9y.js\":\"9ec4b5740c32039e\",\"/knowledge-medium/chunks/react-CHZz_z1A.js\":\"58bd46a62ff8b207\",\"/knowledge-medium/chunks/react-CmXKSC5-.js\":\"d23a9db89520fa15\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DXrfXSkf.js\":\"a1b32f612705ed80\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BExcAaw-.js\":\"20b839fdbcc574ac\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CnF90MX3.js\":\"8365e74f2a47b783\",\"/knowledge-medium/chunks/react-gOig5Sxa.js\":\"cf578affa6bc6b70\",\"/knowledge-medium/chunks/server.browser-CvXK-0j-.js\":\"e7cd56bed2ae3f7e\",\"/knowledge-medium/chunks/textarea-CRH8kQb4.js\":\"9e214ac9caed99ee\",\"/knowledge-medium/chunks/ui-CuR2zr_M.js\":\"43b634843840350d\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"5613df5114f79d89\",\"/knowledge-medium/src/appUpdate.js\":\"8c066a869db78ae2\",\"/knowledge-medium/src/appVersion.js\":\"9a0f314ed921cfe9\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"e03a57bf92e8edb2\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"1c396686588fbece\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"a948fa90fc21db9b\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"dbeb1d7509bc8fd9\",\"/knowledge-medium/src/components/BlockComponent.js\":\"399a72c9e98f8c38\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"f801987fc275c142\",\"/knowledge-medium/src/components/BlockEditor.js\":\"ac2b4d12148c1118\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"c55c3ca707ea9abd\",\"/knowledge-medium/src/components/BlockProperties.js\":\"2f9503fc3011ba3a\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"b5c37b77ea442d72\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"7942332194d538d9\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"d183e9bc3ab93411\",\"/knowledge-medium/src/components/DividerHandle.js\":\"fbe663dafdb108bf\",\"/knowledge-medium/src/components/DraftEditor.js\":\"04dc4fad21064834\",\"/knowledge-medium/src/components/GutterPill.js\":\"d1a704604fda7a7e\",\"/knowledge-medium/src/components/Header.js\":\"b0734a1aa076988c\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"bbaeaa7187f567c3\",\"/knowledge-medium/src/components/Login.js\":\"ada11bdf68f75cc2\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"a297c375bcd683b8\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"e263561b5ee4fe0b\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"960fa8cf08b53ce9\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"bcff309aed4d8155\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"8573a903a66cbee5\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"d03de518e8e5880a\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"47e8b1cda1f71ed0\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"07e225244be7d2ea\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"3f9c1727cb0a680b\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"8e74b99a422ec686\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"8324ebc00112bd70\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"68e4f31439b1fa9e\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"4253966812c0ecc9\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"4e5a6df30c29f092\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"99692d11ace68036\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"59294bb5d75dc504\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"1e0af5af0f8c4f0f\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"dba11df04d82a0b4\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"6e634d56cfd4aa48\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"0f54cab5f9edc4fe\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"42ec20328eabf8ff\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"9b8642eca18baf8b\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"171a5bff6771a497\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"1fbb006809f77e63\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"16759c2c5f098631\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"dfcd3befff39204c\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"b456634d35d106b5\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"811482a9f4396c14\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"6536c0a31046183f\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"077d79479779d2c6\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"a7f9afc070c360e0\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"94e9c5c0b3819297\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"54ef7b39d2077dc5\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"bd513b6b964b7287\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"017f882fee348176\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"ade564706cb4ca05\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"80561fb4108b79b4\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"8f9105935f6d07ee\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"61ba08500884004b\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"268d43f22496df4a\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"eb23f197319a00f8\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"68b58038821894b5\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"d8afe0013caf0f44\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"2838c2741696718d\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"d29108af030b08c9\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"fadf1773556f0559\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"dc1bf15bf58d1424\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"724527cb1c9dc181\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"e627b261ee0aa5f2\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"7fd428d7702e0288\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"9043606d972ee232\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"ebc662a548dd4bb9\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"ee953126be49ae16\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"b85f174889942157\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"c9cdb0fae2e32f57\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"1c16c0c464e731bb\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"a26f48a54f6f157f\",\"/knowledge-medium/src/components/ui/button.js\":\"0b07db7a8b7d2400\",\"/knowledge-medium/src/components/ui/card.js\":\"17fa9b07fa00d1a4\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"94377a96603567b3\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"e6fa602f09eace8a\",\"/knowledge-medium/src/components/ui/command.js\":\"7130af826101c305\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"7dbc72b959ea37f0\",\"/knowledge-medium/src/components/ui/dialog.js\":\"beaff6f2843b8a16\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"4b20b0cdf403e7b9\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"9410cba7d0ea8ba5\",\"/knowledge-medium/src/components/ui/index.js\":\"8ff8df4a7b0dec06\",\"/knowledge-medium/src/components/ui/input.js\":\"091d7a9ae74f14ac\",\"/knowledge-medium/src/components/ui/kbd.js\":\"2f6ed04ab7445350\",\"/knowledge-medium/src/components/ui/label.js\":\"6689bf68e3ab224c\",\"/knowledge-medium/src/components/ui/textarea.js\":\"40773d5828227c6f\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"f79837af6065b559\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"cd52e43b5e6fac1d\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"6ae3715b2e4fe739\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"24a8696f235ea6eb\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"02f2fccdc9cfeb0b\",\"/knowledge-medium/src/components/util/error.js\":\"7017882b9420183a\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"f1e8ed49155a5e55\",\"/knowledge-medium/src/components/util/suspense.js\":\"1ecddd2e6d71ca2f\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"4eda7bdc8c4b66a1\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"351c824bb760cf58\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"9238bbbdf67878a7\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"db3deb2628f47d38\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"d27f0aa44decb13c\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f14973f5d7c6a466\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"cd5a0ccddbe3bfa1\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"63990c768e4c102f\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"a565ab7d33047c69\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"437e07bedb6bfdfe\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"f0869ee0714a2978\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"e6932b8d3b42e22e\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"cf74788c3c5b7156\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"c58a113d011dbc24\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"c0ff0cdb05a18342\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"33037bf34d1e911a\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"2e217eeaa62b4031\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"01491d9fe13a03f5\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"b224ff117d0a0ea7\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"8686d42dab95a19c\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"2550b5b81f1a1f8b\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"396a1eb4cad017a5\",\"/knowledge-medium/src/context/block.js\":\"5195a730734b9587\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"86f4bd567ce8c874\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"b0da7e9622e27e39\",\"/knowledge-medium/src/context/repo.js\":\"841a2c29dfbf3c9d\",\"/knowledge-medium/src/data/aliasClaim.js\":\"79d8007a186293c7\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"b2baa2ae60536156\",\"/knowledge-medium/src/data/api/blockData.js\":\"435e08c9a294874d\",\"/knowledge-medium/src/data/api/blockType.js\":\"cddc2f0cec2bcf95\",\"/knowledge-medium/src/data/api/changeScope.js\":\"5a3baed3416cdb29\",\"/knowledge-medium/src/data/api/codecs.js\":\"58294e386a131938\",\"/knowledge-medium/src/data/api/derivedData.js\":\"aea5c73312c7084d\",\"/knowledge-medium/src/data/api/errors.js\":\"54dc29999d22cefe\",\"/knowledge-medium/src/data/api/events.js\":\"f9b7adb5f3b48b1a\",\"/knowledge-medium/src/data/api/handle.js\":\"2cb18902cfc4f9ea\",\"/knowledge-medium/src/data/api/index.js\":\"41c1487fecc09794\",\"/knowledge-medium/src/data/api/mutator.js\":\"66126e2de6c1e790\",\"/knowledge-medium/src/data/api/processor.js\":\"45f41f587eb5942b\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"73629a42d865feea\",\"/knowledge-medium/src/data/api/query.js\":\"7fc8db4cecf6badf\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"69426addeca07195\",\"/knowledge-medium/src/data/api/schema.js\":\"2cb18902cfc4f9ea\",\"/knowledge-medium/src/data/api/tx.js\":\"2cb18902cfc4f9ea\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"9cc57216ad1d72a8\",\"/knowledge-medium/src/data/api/user.js\":\"ad33d88146d223bb\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"f2de6fc53e2d7804\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"86e281d610118e6e\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"93d8e43b15e98cfb\",\"/knowledge-medium/src/data/block.js\":\"ca92eb2cf5e94fff\",\"/knowledge-medium/src/data/blockCache.js\":\"ada5061616cf7438\",\"/knowledge-medium/src/data/blockId.js\":\"ab9e08a8a82fd2ea\",\"/knowledge-medium/src/data/blockLiveness.js\":\"92b5db52a3208273\",\"/knowledge-medium/src/data/blockMerge.js\":\"5767704bdf2402d4\",\"/knowledge-medium/src/data/blockSchema.js\":\"fe30151cc229decb\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"b4b81bcf6feb1481\",\"/knowledge-medium/src/data/blockTypes.js\":\"f77dae1d1c582f8f\",\"/knowledge-medium/src/data/childrenView.js\":\"f83fcabb2c1c072b\",\"/knowledge-medium/src/data/clientContext.js\":\"d073723242cca4bb\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"a57ead27783b5cf6\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"5b162d060aa47ef9\",\"/knowledge-medium/src/data/derivedIds.js\":\"8e740824f5a7694e\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"df022d41dee43e62\",\"/knowledge-medium/src/data/facetBridge.js\":\"4643929fed1843a4\",\"/knowledge-medium/src/data/facets.js\":\"6d9720e1f6409c1f\",\"/knowledge-medium/src/data/globalState.js\":\"609ae75feb1794e4\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"53c3a8573e237b60\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"ec38661f40f70ddf\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"274d8594fe3e1c72\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"1154815b4e98f31e\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"50897ba7ed3cd3d5\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"623270bfa72d96c2\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"4a1dbec4ccb51c89\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"88388d9f42e0da09\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"9bb6f7aa7aa02fd3\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"e632867fe7b06303\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"99480bcb861fa4b7\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"a487b12234ac1eb7\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"5bdb9c3b75c98ebc\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"3d8cbe5361ba324b\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"bd67f0080c686f1b\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"2da5078590bc7b2f\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"2ab73203853085c1\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"9d9d8081a9165c8e\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"82b31e5eecc740a2\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"aa7ca1557844617f\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"e369fc6f435a8754\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"a711143d9f6f4b63\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"91b6fd6324ad6571\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"0afd2ced19985f76\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"1d7f93a8221a5326\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"700300c25dfa6f3e\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"6420b61f314c6bc6\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"817a015d06005176\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"abb9e72ca2cdaf79\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"df288de1f4693c93\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"df1a60215989f1cd\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"80be0e5e6e4b6ddf\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"1ec2847db4b93e9d\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"6234aec860bb107a\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"57817982d819ad1f\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"249fd51eef2046c1\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"5e50ad6328e47ee7\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"deef55953e7dde1d\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"6ea67ad748405a9c\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"c351f081a8acd593\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"feb64aa6ebe53e5a\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"671965dac1862625\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"56dcd1776751f8fd\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"08b9ee42bd1b3c04\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"fef8ee90aa53d24c\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"85f127f8624d0b7f\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"e05116c981b14ed0\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"35020c08cbafd861\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"6e181ebef5743616\",\"/knowledge-medium/src/data/invalidation.js\":\"54e7db978b0102d3\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"2aced29b10c1f257\",\"/knowledge-medium/src/data/kernelPage.js\":\"6636a68727621b3f\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"068d4ed1bfb48dbc\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"f452e4a356a5f5c8\",\"/knowledge-medium/src/data/localDbStorage.js\":\"4f3f5bc8c7040d67\",\"/knowledge-medium/src/data/localDbVfs.js\":\"8c23927cdb1a34e7\",\"/knowledge-medium/src/data/localSchema.js\":\"5688f4d01393acd0\",\"/knowledge-medium/src/data/maintenance.js\":\"2ff83e19b7496930\",\"/knowledge-medium/src/data/mergeProperties.js\":\"1d296060fcfa2214\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"d53ec4176ca28a3f\",\"/knowledge-medium/src/data/migrationsPage.js\":\"550775f86da1ac84\",\"/knowledge-medium/src/data/mutators.js\":\"5924c946c2e2aa69\",\"/knowledge-medium/src/data/orderKey.js\":\"fcbaebba3934ad8d\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"bab8e25a53eab705\",\"/knowledge-medium/src/data/outlineSurface.js\":\"d8556e6161ee7823\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"ddc24cc15e715d8a\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"3109b9df86778b80\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"4e73885b1a9b7ef2\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"2a29c488010d2aad\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"38d137b869c8cf06\",\"/knowledge-medium/src/data/properties.js\":\"0579b22d279b9295\",\"/knowledge-medium/src/data/propertiesPage.js\":\"27cf010f3636a4e4\",\"/knowledge-medium/src/data/propertyChildren.js\":\"0c1af42919c4e059\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"7581eebdb45ade79\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"dbea864b75b91496\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"995d27b3994aa368\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"6e65cd0c6a4b38c1\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"857776e766012e56\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"00f201ce31a83c17\",\"/knowledge-medium/src/data/propertySeeds.js\":\"5a3cf889e8a9a71d\",\"/knowledge-medium/src/data/recentsPage.js\":\"cc2776e9ef6fd04e\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c70b84c09cad5744\",\"/knowledge-medium/src/data/referenceBlock.js\":\"ee1fef9980b59ac2\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"54d4704221c86260\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"d53958907e9ce6e7\",\"/knowledge-medium/src/data/repo.js\":\"fd083aa79ab5fa63\",\"/knowledge-medium/src/data/repoProvider.js\":\"526c3c92e6ee3750\",\"/knowledge-medium/src/data/rowProperty.js\":\"c889ef99b28e12e5\",\"/knowledge-medium/src/data/searchFilter.js\":\"318ba937af820c5e\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"d9a2836ecf1b5d61\",\"/knowledge-medium/src/data/stateBlocks.js\":\"c0b30c022b410e93\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"9adfac0ecbe8822d\",\"/knowledge-medium/src/data/structuralInsert.js\":\"3c7c7bd1d4b60132\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"50159a228dbd00cd\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"56110d2c7d7158c1\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"7d5438db239cd596\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"cb284365c7d9f470\",\"/knowledge-medium/src/data/targets.js\":\"f95390165f63915f\",\"/knowledge-medium/src/data/typeColors.js\":\"8b68389dab7f2815\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"5283c47c633296d6\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"c4912e036145f17e\",\"/knowledge-medium/src/data/typeExtraction.js\":\"b4efc04d2aeaffd9\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"129ed6c5696a28c0\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"4588cdcadc4e9864\",\"/knowledge-medium/src/data/typeSeeds.js\":\"7218311c9c9d3fb4\",\"/knowledge-medium/src/data/typeTagger.js\":\"b1b7811bbb065b4e\",\"/knowledge-medium/src/data/typedRecords.js\":\"a77b10ed88baaaaa\",\"/knowledge-medium/src/data/typesPage.js\":\"cf5448127ba379a3\",\"/knowledge-medium/src/data/userPrefs.js\":\"edc4a4329e88f88f\",\"/knowledge-medium/src/data/userSchemasService.js\":\"3a61f888f8fcaa40\",\"/knowledge-medium/src/data/userTypesService.js\":\"3bbe89f027bf51df\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"33313423439654ad\",\"/knowledge-medium/src/data/visibleChildren.js\":\"4681d2fcf6d62a3e\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"52a9d8344392dae1\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"429346c50241c1aa\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"fcd1bbc83bb8d30f\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"a5cbb9adeac1a773\",\"/knowledge-medium/src/data/workspaces.js\":\"3a75b77ef9b0bbb9\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"4a8960889fb3ade7\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"a8e68ea9ec856a05\",\"/knowledge-medium/src/editor/atTrigger.js\":\"b31aa0591d0cdee0\",\"/knowledge-medium/src/editor/autocomplete.js\":\"51674ec59cfa419d\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"dfb7233648551d89\",\"/knowledge-medium/src/editor/contentFlush.js\":\"11c7e959f3255cf2\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"ed633fbf58ee434e\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"f98cb644a30c7e6f\",\"/knowledge-medium/src/editor/insertImage.js\":\"1786043b3bd009bf\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"315e11169e56c4f6\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"e1f0241878794056\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"047fe0931f09454c\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"e4708e411343c88f\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"ea037ca72dcd6eb3\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"7cd80abb1ea27141\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"cc2e039f8fc59199\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"ac9409684dfa1789\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"f40dbd23448d1786\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"5cd874071d082d8f\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"4dbf78ef2ac42de7\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"d3bd650f8640b5db\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"408f5d8f6704ed14\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"bc1d2d04c86107d9\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"e16d0559ff906e9a\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"3dd047f21e457082\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"553ba6bc8eaa5a8d\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"f6a328f3d6264d1a\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"b7198a1e7010d6c5\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"ecfb7f5ece0ea94d\",\"/knowledge-medium/src/extensions/core.js\":\"96a050675a939172\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"7bb8c4b8a5b0a766\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"41784d3be9ca084f\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"1d796ea11e126213\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"fb1bd5f148ac9921\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"db058d2d81eb3a6c\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"8d8db7743dca44c1\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"828d08faca7540ae\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"cd67788a7ca90936\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"ba2ea34aa94dda1f\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"2fdbd9fc7accbb77\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"6935dc8b39040aee\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"6a41c65a964a65c7\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"aca5c112edb8f518\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"7a63a280e71465c5\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"f8f5084086049612\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"ff4d380a5e58c389\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"0beef1a8249d9748\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"a7127f1e45f2e3e8\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"501389c5953e5006\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"21fba55d90c3c3e3\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"444e882c78689651\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"3f483878e0e186a7\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"c4b01871ef4a4481\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"8e2aef80d20d10d9\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"026a335c1474794a\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"261707f3508cf018\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"8355ab8bf62abbe6\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"4f515dc464351f87\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"1855568330f5cf73\",\"/knowledge-medium/src/facets/facet.js\":\"b70bc26d56742408\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"85358afccb464b2a\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"f4a4ed064bdea515\",\"/knowledge-medium/src/facets/togglable.js\":\"d27d9a993e325c65\",\"/knowledge-medium/src/facets/variantFacet.js\":\"567a34c918ff0212\",\"/knowledge-medium/src/facets/verbFacet.js\":\"519b1f47eff83f58\",\"/knowledge-medium/src/hooks/block.js\":\"c17fbc0cc7e24eb9\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"43d1a30b83f8da5f\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"e63860c66c851ec4\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"afb04c90308f21ad\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"6ffb858bb66383ed\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"5ce5cdfa96426f70\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"eab1bb7544166723\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"94981388567bf622\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"99468b30f3636138\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"162b60453b776e65\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"4fa807138392558f\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"b5cced2471f41717\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"06a862c50314ffd4\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"d3eaa9c00080594d\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"5cd6364c146541aa\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"524c71fbc313613d\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"14d038aa72ff8a43\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"c69bf064adc57322\",\"/knowledge-medium/src/lib/utils.js\":\"9d835281235490e3\",\"/knowledge-medium/src/main.js\":\"f932063cb220c3d6\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"ca445289e781e394\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"c001e9ecbe0e3b63\",\"/knowledge-medium/src/markdown/context.js\":\"30fe4657a4614d79\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"d049e39014d8b290\",\"/knowledge-medium/src/markdown/extensions.js\":\"353546a92530b628\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"8c945301acf3d43c\",\"/knowledge-medium/src/minimal-editor.js\":\"11339ea3cc310c22\",\"/knowledge-medium/src/paste/armedCut.js\":\"5c2fd5ab75ac63ea\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"5ae5d7064f9cd725\",\"/knowledge-medium/src/paste/clipboard.js\":\"66b6c87eb004ac1d\",\"/knowledge-medium/src/paste/decision.js\":\"0ccda045317ba4dc\",\"/knowledge-medium/src/paste/operations.js\":\"45751b0c84531559\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"c31e12dbac0541f6\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"2101a43bf5b4ca34\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"06114c8649c9f6c9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"06c8374edd39f1a1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"614842ef14873eee\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"508eb5348e2f8eaf\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"de751797363d1782\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"4dcd2939374a7b96\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"c3d8f0c4005e716d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"79da86f6d3c3b011\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"78b8381026391741\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"3d4670995ae9ea0f\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"71488e731b4010bc\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"efea8efbe58d80d6\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"31a0f2dde36ee8e8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"cc349832703d55f4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"1b7aacb0fb6f6660\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"b1b31dacdaee1f11\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"cb05cb20e34b9495\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"bdf5978cbd5481be\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"232d56a1b27f2c9d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"1d9292d173144c5a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"aa35575b06976081\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"3c1623df768cbb49\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"cbe7340bea3d5816\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"6d4e66eb02e64578\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"5a6a2035b822a77d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"36456f41a3507f41\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"3d5166ffcb00731b\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"0a53f6e091507ba5\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"bde32f43e520c3b9\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"b23e35705631b6ef\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"c275c2130b46a69b\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"c083b0ace3c9806a\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"a1212d0075f04815\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"8c0efe11374735c8\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"3fd836a7a068eb48\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"83f017da254b235d\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"7ccc9377475b8c33\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"7d6e9f859f559dc3\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"89cd0ab6bde15342\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"04293cf50b68a290\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"d04a9711e5b38d4a\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"fafd7bcf9c61ca5f\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"112445d7ff86b069\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a621d0a10863a4b9\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"a85d7c64be88a0c7\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"0daf35db18176da7\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"b35c1755d0a3b238\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"9fbadb988790e20a\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"4a51c2a7dd6975cb\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"ddee26fe29db1a9e\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"701bc987ddaa3a94\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"129923f0e01faf51\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"7ce95bce129d2e9f\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"fc952927d294fc43\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"dad0bb16e3a6f00f\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"677129397b3adc2f\",\"/knowledge-medium/src/plugins/alias/index.js\":\"f75cb48285538d69\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"61f5f460d07b7bf2\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"81ca7c834843a61a\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"d2b28337522dfeb3\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"2d3d6fa2239c0059\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"d8815b16319a9e2e\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"78b3737ff84994df\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"2600b7773a0e9694\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"443c31bf7671ea37\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"ceda89bda9851b86\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"9c0703186bb1b827\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"d3e1b12f9450f375\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"13917d89501738cc\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"1a41affbf8014701\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"1af1ea0ffc82be46\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"249ba94de5833399\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"b52218a483ae3cf3\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"ac6dcb6fa01bfe3b\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"b6ab1b7d84d8c810\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"b08729676a490b08\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"09ee4710f37c5369\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"4bedc79b073e1ce4\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"fd86171f523421db\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"7309f1963478aba2\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"8d322bd55adab9dd\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"ee11ea19881fd8cc\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"dc0fd83a6dc78c5a\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"7678c3cf3ed29cfa\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"1583d9fae93ce875\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"d6e8d06cb7913ae4\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"37a32e7e9c8cc38d\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"c253db766f8ddaa1\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"a0b59f4e258e5c4b\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"ab24f789433c5fd6\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"111082b56c9ff0f4\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"26306492df55105d\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"10948fcba5bb8af9\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"99a1a31401a60aa5\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"93360191c6b173d7\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"df0587659b567209\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"254defecffe6eaff\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"d97c3b5feabee22a\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"0d63b4dd7f4228da\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"6b477cb1474356d0\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"18b99d6f80498e73\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"be561c84ca5d0e21\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"b23f13d83df454ff\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"c54d05e9f2d2d5ea\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"fbf58ffdd07ffd50\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"ece6fa9584f76c1b\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"397edf065a114df6\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"afa904b46ddc2e46\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"1563f932e1dd4187\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"e25c8d01733cff71\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"32a8d6ddd4151fcf\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"915d379d9f4c8df3\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"4995374bd6297d46\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"d4ccf68c626ff6c3\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"f5f739b26ae3c3f2\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"4fd3080a69a20080\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"aa1338ef540b9eae\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"918d941d3ac92783\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"8fcf9a49c01040ae\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"a119bee30971d288\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"e5d52b1ceeb56669\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"0b6c968bd7eba4d5\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"133c62f1b8cee457\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"8989db77940eca3d\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"ff6fe324dc97708f\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"d8d24ee0cb6556b9\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"6eea8089cb2326ee\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"fa3bf28250a95b1f\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"85951677527ea4ba\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"763a77ec6912467a\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"cd4d0d48d6f25f1d\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"48d5a856d11865d1\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"88ea127632a52181\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"ccf9d2ac77752c98\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"0d6e65d400915336\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"b3f23c69f2b10fd0\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"0e1be34af9aeefbf\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"3bf6fa6818988560\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"2ca956c776f368e1\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"98826ca255b31cb0\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"90be9f3e0cd03138\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"3f344ee6bf9294f9\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"4e2c761dbae6a8fe\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"c87f63f2087f6713\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"af098523d9551e18\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"56ab85f092b36062\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"8b7a09407e7f5066\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"01e6b83298f1479a\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"bca62ba57dfdd5c2\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"c1b8f9c5d6b270f1\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"50870edd5db009be\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"dc20eb052e52bb78\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"cf3ae1718e0003e6\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"9c45666e121a162f\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"de1a1891c109fc1d\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"82ff0cccbc54aaeb\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"c7db233314b7b71b\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"edd84acc807696e1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"da84329adf04b965\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"c2b8bba69c087def\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"9f1f260fb63f82a7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"6eaeca941322a388\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"03b67daf03ef2a19\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"0ad47ca702c2ad54\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"8338132650c10b28\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"d4af70c613486c82\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"9c90dbfc74fc33f8\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"f22d46dc2343e21f\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"30cdb31f4c6a0ee6\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"dc6bae50c8334cc4\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"587b64e59058c506\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"1ca1014c053fa6fb\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"f3723b54efec6fc7\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"34a208645f772604\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"7e2b2f5c7aff33ee\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"b15daf805579287e\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"94f52e7842272362\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"9a1cc0a491b2c67b\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"2908c972f228fe49\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"58ddd6e7e95b489a\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"2dfdebd6eaa52894\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"9e1994a95ff16f33\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"4123f20d3b38aa72\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"76b9793ccfbeb334\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"0b2b6aa22d8de7ba\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"4708587e7485bfdb\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"daf2512cb425f2a5\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"7d8f06ae5bc7864f\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"ebf57c00a641f230\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"2ef191ef86e99434\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"fd3f2d286028bb76\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"601f7a1cd5c61ee3\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"ac751a1b0327b5dc\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"dde12cc6392bedb1\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"c4d3e3f76ae5e8ed\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"5a1666b6c69f2952\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"5d6b4f4401e519a9\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"4508724aee713826\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"97bdf74d78e4256a\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"1ef8a1c60fbc6039\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"80ffaf0b98bc695f\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"3e85b16dff57cff9\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"be548588cf0ba6d4\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"a4fa6e5ae75f7941\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"222e8c6c53f786f0\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"5be8d6266eb82885\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"84bfe3480afd8954\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"4fca54c9f6019011\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"161764ef52e71259\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"a561510d1d184c4e\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"fb566db327afa327\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"75d9f70c4ae2f7e6\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"bf2d9c612a567079\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"6e4f22015ba96731\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"51b23a7d54125037\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"4478b747869abbb3\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"d0279546b290adea\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"882874e69971f4e1\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"dc2dd7d8121eb8dd\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"10949b80369412fb\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"3461f0e263a4f1d8\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"38d2afb8209cffad\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"aea1c7738eacc5db\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"8c3ee230e2e31d74\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"f89b31bc87e80005\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"45b0a959e3c51789\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"6f6cdca300727102\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"acdda3c98ed23c1e\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"193340c53c0e541a\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"fff5f82c11d3220a\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"9ad038968575352c\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"406036f372a8229b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"4d6099f2870f4ced\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"0875bbe73898ddfa\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"36ae868641f6dbc4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"6065ff272d5e2324\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"1d5a23c56943b10c\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"670b4680819c7315\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"d5bf386f2b0287ae\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"4926152044d8d212\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"2b296b9029de6a84\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"6eef8b879dd9780b\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"9e7bdfdfcdecc4ab\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"da279c615ac315cc\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"7ab43b717cdbe7c3\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"a8e60784f4681ac0\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"ee1db2623a9f5dd8\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"296adc61ac391a38\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"16ef1f4ee92ae175\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"9a93d66142eeca24\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"50849d05a2afc4f6\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"286ffad9d79f1565\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"57cc8e24b6eb1797\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"5f5c1e88a27e2569\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"776ba40884f75c12\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"4b2bf7ae8e40259b\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"3d8e1b6e30f3cb82\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"fa6e735409192e6b\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"0bc42d24ba607387\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"628eb4c847eab512\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"331ba842cef17a89\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"7c25d295d75cfdc7\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"865f69a6e8de442b\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"0fd08718a45cb989\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"02cb836f370cd65f\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"9590c15f22899893\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"90ef55be0bc0baeb\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"8c2339e9d956cd5f\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"33a6ad7fddc893aa\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"c9c88f0bbb5f2a1b\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"aa1f433ef9af477a\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"12c0ba4351975863\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"ea86876f45e07b3c\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"af4b2193718e6191\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"fc6ddf83a19063af\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"9fa471131e5f189d\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"9934bb1a6fbc5b39\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e0f7ca1b47f291e7\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"24fe4e375f0b1202\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"5fd1d4c1704f8c8f\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"a7cb9b0a5c35ebdf\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"4aa04ac6f176be3c\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"b0b99fc5460fb707\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"0a86f10afcdd701d\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"4ba66354fb0bdb5c\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"e50afffbc280430b\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"b8f0864796c287bc\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"e4f5d851ce3b75f1\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"d305935e75061198\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"8a88adbe9f482eb6\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"14100dcb6519eeb4\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"c2aa6c877372a4bf\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"1f3916ec2fd9c193\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"50dbbe09cfe6640f\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"e0108882e7af98a0\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"84546be01cf6722c\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"51e8875ed26798be\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"64955ee3198fc91f\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"719c52ba6bc3bee1\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"a1643472420d81a2\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"0025151e28380bb0\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"e9818358a0ba8d9a\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"dc737c90be965253\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"8b19a499c9ae21ff\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"ee1bb9a5b71ae6e7\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"2f60ddbe3bb467fe\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"47eaa7e0432e20d2\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"f8c3b47972987ab5\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"37badb1a53f2679f\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"e94abda0d9b379f1\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"cd1a6d8072ea231f\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"74292fc09dd221d7\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"8902db21fc04b0ed\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"18fe734737c5ea88\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"0a43f3643e8883ca\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7b22e5eccc7dc044\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"42650f72ff2bc1aa\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"619804371257ed9e\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"f4f962a6e471c40a\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"edb576a4ae3f553b\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"5fb2b8ba3ca9eac1\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"cf16e6479b351bab\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"98f0b90af62cfdfa\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"96e64f5895f98bb5\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"e209180e396e1485\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"9c1cec387122c155\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"8449da5981720f05\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"2089796687566136\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"ff4e2071666f0b1a\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"b7ffe98681b1f703\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"8b3fccfd1f7b6534\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"5a7e8a5cb71be0e7\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"f78ef3a5135b0a01\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"e82d589e9739b989\",\"/knowledge-medium/src/plugins/geo/index.js\":\"6c7eb7a9c0ddb33c\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"5acdf0e49659ccbe\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"e1d1da77501a13c7\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"a90c392689640b11\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"45e7f0a00d6dfe7e\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"10294d84134ee326\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"8c97fb2321b91f86\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"623d213f3f0ac725\",\"/knowledge-medium/src/plugins/geo/query.js\":\"27916b676d3431a5\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"e855e00bbc9d415e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"d3b369b9809eb11b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"01c8a846ede9aea2\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"2ec56de0b3f4018b\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"3122c6a9b72801dc\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"bff05728f0310d05\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"5127ad6f2e3824aa\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"5a07c0a8ddc67a24\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"2a6ff61a25c64c17\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"22d2258c4b7b55b2\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"e764895936e0e099\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"18a86ee9f97073a0\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"a6e7aa02dd610eb9\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"a2b2a46a8c1b9dfb\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"1ad96d5fe18b6470\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"2fd4cc5fc4b5edcb\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"99a54a033aa9bfc3\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"4a394ff21d79a64b\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"57169aa7adf47c3c\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"ed72719f8cc4e4e3\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"36f25cb5b70e2b0d\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"43a24b51c5a9ef1e\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"6f8271feb2a4064c\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"4d6c1cd4317bf8c8\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"c7ff3e7d1a699902\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"593a8d2a63ac0bde\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"69dd5fc83652ff70\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"28e2f9e6bf3ad005\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"fc8755dc03ef5f29\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"57a6ce0f1d448ab1\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"eaafa8c8fab6d9c1\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"9114336f160a5db2\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"55cb7423986ed593\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"513d6256d944c01f\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"16e26f325a19daa9\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"193b99853773ce53\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"364c55115b62e1f6\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"dcbb47e63c420335\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"7ec2bdd8fef152dc\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"05c6be32e0f046d4\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"907e60e039b9490b\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"16b9620cde655a5d\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"848ed96f642fc9bc\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"c6eea1878a44f26f\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"44a2f765161babd3\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"e8031ec2fc8696cf\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"331193232d83a3b8\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"1021f01d9f7c6231\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"370104d1d867b62c\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"687891fa1dce2182\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"0bb249d38b382b36\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"beb3cc9fc88064f3\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"154fba87f45a9646\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"c7d68a869a638a94\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"e77d8a0dafa69c51\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"5136bd739cce00fa\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"8cb9e14f670def0d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"16e7aa0fe1516b4e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"43a445c570aee3bc\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"72821b1188156e65\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"00f4495a7de3d5b2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"5814531828670c86\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"07a44bcc3fdffb8a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"02d3e7fed7c0b1e5\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b066ad1b4783b174\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"03f56c65ea44608e\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"aa2bc351ca96a81c\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"783cd7d64c49ea37\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"99a0780da8138ccc\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"dda4e4c0271f07cf\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"ef22e62a66ba56dc\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"2200dad8684180f6\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"253373fbf5092594\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"2cf6ead25a18368c\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"146897579622bdab\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"ec780de7902e6a72\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"a3adc13ffff9a303\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"9511e398b0b9de88\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"33d45d1eb8a30865\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"5ebc417462594468\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"ba4df1c7ec234a6a\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"73e1e2d5fe66aff6\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"4b5b9432463866e0\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"58770c04ba255af8\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"8010c62d82bfcc62\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"dd0879b733c56330\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"fd4eb864f665098b\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"f5969430adb6da91\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"0b364acea084ddb8\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"1ad9ed5f817b3dc9\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"2820edaac011cda0\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"5765d2ce5d19bbd1\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"d69ce4a3421382f9\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"2b3f576821c6aa9b\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"c9baa0155af89768\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"e83ad0c1b0eaab51\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"6a2db9ecf9f77874\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"1b16897b65487124\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"a3416c7df32913ff\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"48f690c700c083d3\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"1189b35b39f0d921\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"79c0592bf8800391\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"815c0fde505751ff\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"49cdd505feff1ed1\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"df1128bccf490b03\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"064a8b3163c35572\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"255118f9d57b3b5b\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"b8e8af2c8a93cdbb\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"24d496e73c2359b5\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"0cf159100e086e0c\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"620f12d44809f8a3\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"2d9dfd2fb614251c\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"fb0a81be24515879\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"f78eccdcf60408b0\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"6d22f2ec676d1a3d\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"1ec72ba340bc55cc\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"b8148d903554df44\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"8e38157dc5f6977a\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"b7caa610805957bc\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"a89fdd3993e4b9d0\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"71fd0e3527db7956\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"bee295ce5f708fe4\",\"/knowledge-medium/src/plugins/recents/index.js\":\"d8b8da4f3b25d175\",\"/knowledge-medium/src/plugins/recents/target.js\":\"c7d322d33f8e70da\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"0fe2ebaef8994a49\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"f24a5e4652fcb7fc\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"b1c5921b46adad76\",\"/knowledge-medium/src/plugins/references/index.js\":\"c918a7e133f5a062\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"5a1b1e82625c76c1\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"ba605c9954ec6419\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"327321bc05aa251c\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"902b662b309ff8d8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"fa8a7d564659c6d7\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"ac4745ded3282f44\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"8cd28a62dc2dd432\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"085c0bb7b8b5301d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2a9679d8622fc56d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"f510564839f54441\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"81d7261d39a620a8\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"95303524584ce41f\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"1a6204f97d9c6963\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"3005499dd1a4382c\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"ba6bb5c9aacd9bbb\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"c2471c3ff8614008\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"8269aece7432f2b4\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"dd15ecdac37d4050\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"885affc3cc822037\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"3f5d4fd1cccd46d7\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"cee6b3ea8ad4caa4\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"5996c9676ca0b3c4\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"d58b2ea6fc29dd33\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"19561c4d900f6da7\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"cc63ae4313910496\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"6bbce39344f4020b\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"8fad0e17bb9b7e05\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"8994345f582042e6\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"483f0867cd53cfac\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"1e1561dbe08a6e42\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"6017a4b5ed1bed36\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"030d380bea77d1b3\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"ab74e59d5024678d\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"4b83a3ecca6f5d45\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"3de3247d8cbd352b\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"847f876753d74c11\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"336044007b258ae3\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"f8aa8858fc704f61\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"e931a70e1ab85d30\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"ef6d3e00dce17ea9\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"facfa83abc2453ba\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"1f50a89e8f368c45\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"829942885e501046\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"9c7cf3720cd40ae8\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"bd0037c3299b76d0\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"31b405b7a768a5eb\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"b3f2074a3c92520f\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"938c348f6667c669\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"2f90067875fb9828\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"173052847f4f10a1\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"6843a44d3b7d0376\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"2a3af0b0cbfc2bb7\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"2ab77c3453f3343b\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"9a52ce0cb4ff5ab1\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"50fecf03f0699869\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"42356f6bbe36ebf2\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"1d181a3ef262adb5\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"5694f0bc5eaeadd7\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"9f5d4853f37951b7\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"7fa01ab483bb1e3c\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"3a8fdf4e9122cd8c\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"4d20f5a46cc7ce02\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"61c758fcdb0e3655\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"a2e7ef95a595fb1c\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"2288feddad11e6b2\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"4a2778a9d429bfe3\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"89a1b2d64deaa70e\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"737ebc204aea0164\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"90b0381b55982be5\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"dad57ffa276d92bf\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"911656773a87f0e2\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"3808e1f24e68b9b8\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"cfb1ac5d5cbb6ba3\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"008c171a2ca5fa11\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"8bf0b3240addc9e9\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"44b18b3f527ba21c\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"ae30954d585d671a\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"37be8ffbf574c83a\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"0e452cc10c94031c\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"c621b1deaa82cdb1\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"1ae3e1c4a571c9c5\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"85567d4927456a56\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"dfddbdb000be0e8e\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"4b99fe55186c3d5a\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"f1d34e57111f1fef\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"81728132aba269f1\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"554ec6bee254a012\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"c1a0abd199058461\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"29ce77723a8b26fe\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"78e45655f0ccd145\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"22361fef386261ec\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"701cebf3c6abb0e4\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"60f62bcad2b0f5e5\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"45881370cf07e616\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"c401291eba56fc08\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"d55b64c7ae477413\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"8fd96d9cd047e279\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"96f3b35ac96ecbae\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"2ba9bbac7c45f794\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"f9a6a5b74e237e23\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"98ad326d8df45582\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"f644481542a520a2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"38618de60fe8b08a\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"03ca567e8149bc9c\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"0b7871f1e9a71ab9\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"5f037e4db9196fcc\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"63de87baa3a146ca\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"6bf3767b56c99056\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"7be15fd5a0f55b66\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"8b252e8b47bc1aa1\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"1c451cb0452ef5f7\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"595026879f7f1316\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"1ed126e35c3875cf\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"03de8fc735f1dfd7\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"2e8aaa75d10636ca\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"a4139753525aa0ce\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"fb2b3bf6e0e3b232\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"881fb14ead182f9c\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"d50c828d8cd22a05\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"41bc4616a7110b22\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"381055b4ad1ce374\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"064e0e6df4bc4d7c\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"337ca89c27a30b64\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"daf0f4366d9a3edf\",\"/knowledge-medium/src/plugins/tables/index.js\":\"0e4fe4d787ab0754\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"0bec6dec196ab3ec\",\"/knowledge-medium/src/plugins/tables/model.js\":\"c3ad74798f500fd1\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"cc185e80c5398e03\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"4b9cc06f45ff448b\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"c558d6787abb3b1a\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"325780d01a9a3f3c\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"bde96e412144f478\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"0785f1a9a21993cb\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"b340e8d0a1ae1ffd\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"7888b6af3ec830e4\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"e1a32dea65129a9d\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"2958baf8ff3590ad\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"a6643d153c3ee21d\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"dd994e49635e9011\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"2e763fb0f9c357a3\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"1c96c25685fea626\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"8cd697a92bcb313b\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"b0dea24b67350dbe\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"e88919e5768044a7\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"9e9532ce15e8b25a\",\"/knowledge-medium/src/plugins/todo/index.js\":\"cf29ecf1049f3920\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"87d05cb0de7a8754\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"0ea53a14d1189ae3\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"fcc2c0266097f97f\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"aa2d229882f6eb41\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"ffa1546bd9328913\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"e304d89c6a61790b\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"8fae5926e037842b\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"1e0eedf556bf2beb\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"3895adfd6b672ca0\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"3d0d2806938e94f9\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"fb739b6048718969\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"8934ca6e67f548d1\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"67b7e731eeefa1b6\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"65957ffeb6bfb860\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"b2d051a18404c40a\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"0432dd65efb811ab\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"cefe67cd09701932\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"9285859dd7f2e62f\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"70f61e895a4d59ab\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"66e2ed3d301e7e6f\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"45c9cfb4fa8def49\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"7fbf703b9754aa50\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"876ab7238903ab05\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"51760bbfef8d2a2f\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"2be8a3dfb2f3a2d6\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"6fd48084bc4d9e60\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"f8863ef09611ad65\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"bfbe3cd6c08c507e\",\"/knowledge-medium/src/registerServiceWorker.js\":\"294037007f8c57af\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"408f97e4269caa7c\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"6a02505278dafa8f\",\"/knowledge-medium/src/services/authStorage.js\":\"6cea15f957e37f76\",\"/knowledge-medium/src/services/powersync.js\":\"ccbfcab85432d9cf\",\"/knowledge-medium/src/services/supabase.js\":\"bcc057aad7827cba\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"76d400aabf624d7b\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"889f3b94a98a4007\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"ff040d5e207855bd\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"be0fddaa5c953f3d\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"ac9ab9cca9be1763\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"12b4a35d122e4d9d\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"3146aa5793c8d1c4\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"ef84e0cdb6d53aed\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"43c61a68ba5503fb\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"b16b9482b0e9684b\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"0f9f2746742c5e01\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"62078fd69e14cbf6\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"0033232076d001b4\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"6c5ab540e0dc06da\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"c0efbdf56697db34\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"0b5f350a32c25fc1\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"9753f2cfe9e07bf1\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"1b4de6c9beb68a9f\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"57ea396ffc56da3a\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"25be71474f7d74c4\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"89ce682da68aa540\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"ff7d86a92a6a4d86\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"b907b3071dc4f1f2\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"e77286fd1b8cb5c1\",\"/knowledge-medium/src/shortcuts/types.js\":\"156d4827f5827c1a\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"574f911b42575dcb\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"45e392790809dc70\",\"/knowledge-medium/src/shortcuts/utils.js\":\"64339caec2059d07\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"58428b0041bae99c\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"b89e7a93cfc79b88\",\"/knowledge-medium/src/sync/byteTransform.js\":\"228ec6b30f1dfc39\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"b17c31e89c37bc65\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"a0d785d61ac7e9a6\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"09d2cb8fea2f82fe\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"b3b1bec2f06673f4\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"9ff3b860b168d4b1\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"536871fe7952f747\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"53101383b39a1d10\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"12abccd57c231eae\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"855b1e6345d0b6b4\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"8fb8fdf822df4be3\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"1f27749d27fc4b13\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"d52f1dcf538ecc96\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"b893f8be433bcd26\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b20cda9a35ecff1c\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"3746c5d8f9268845\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"c88fcb30d82b6f11\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"07c9cc3fcce8d01e\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"8d13f63cedee3617\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"b5f04762b686feeb\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"c400b7b8d0b6072b\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"62ef04b4537acad6\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"7b1188d78ffea37a\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"39f090a74b95a0f9\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"ed8e9c18b833d41a\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"ff2b21ca72ba1edc\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"35fa51f09b14d865\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"b5c6ee88b8097fd1\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"1dd6d6d115913300\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"5d19e8379a087f9f\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"cba90ed623c0a8ef\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"2d16be815c57711f\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"dcbe7af7e788ded7\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"0273f8849237c60e\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"114eb38c5941eccc\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"84126e90ff1af7b0\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"b64bc07fd8714c43\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"bba0e70a19bda43c\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"bfe37f796f0e687d\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"965b1f77e2bba493\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"aca10f560880921a\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"db6bcd659cbb7eb0\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"5f74b96633acda83\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"af3087ccdc5393c4\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"f8048c52304401ce\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"0de64d51f3e23a3c\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"2fd68b9e8cf44a7a\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"10228fef42a1a9e3\",\"/knowledge-medium/src/sync/transform.js\":\"c44071a5a8ba8e4a\",\"/knowledge-medium/src/themeBootDefaults.js\":\"b2163f8e6e36b0d3\",\"/knowledge-medium/src/types.js\":\"9d22549bbf84efa0\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"7a1fec0c54267270\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"07eed4c5fdf6c557\",\"/knowledge-medium/src/utils/array.js\":\"ce786f5cb12deacb\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"281d2ef86eee191e\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"77c483d2eae8c219\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"f4086ee16d6f2e84\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"5baed041e02ef533\",\"/knowledge-medium/src/utils/callbackSet.js\":\"fa37feadbbb82cc1\",\"/knowledge-medium/src/utils/clientId.js\":\"783108477282ff3c\",\"/knowledge-medium/src/utils/codemirror.js\":\"78e76f5480c6c6a9\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"a30757e9b4b82ad9\",\"/knowledge-medium/src/utils/copy.js\":\"3dd39adb7bdc1056\",\"/knowledge-medium/src/utils/dailyPage.js\":\"a91e0334d80c743c\",\"/knowledge-medium/src/utils/dbForensics.js\":\"adb1a51ceccc79c3\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"fbc435fd046cee25\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"26a8c331f7ad1a4c\",\"/knowledge-medium/src/utils/dialogs.js\":\"9c22009990aa3481\",\"/knowledge-medium/src/utils/dom.js\":\"b14c7be79e7ddaf3\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"1b2f8d7c1dfdf4ab\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"a38f729a8176e68e\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"4978344bc97d62fc\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"c752f2491f143116\",\"/knowledge-medium/src/utils/flipSlide.js\":\"6ab376929df4fbb0\",\"/knowledge-medium/src/utils/fnv1a.js\":\"d9e89be78fff9045\",\"/knowledge-medium/src/utils/formatBytes.js\":\"9c8e9db6f69e2398\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"c56fe8ef2b82082a\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"58e87ecdbd1b17be\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"fd5513bc54848330\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"4876134161cf17de\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"f6f7bf685e853730\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"b27c07c14bcb515c\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"a9eab13c91476f1f\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"1858e30026e319fc\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"ef77d992872c5a08\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"687c7598dbf8f096\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"271014e7290bdaf9\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"819c8030198a9c9d\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"5c499b01891a30c0\",\"/knowledge-medium/src/utils/markdownParser.js\":\"8d16103dfbfd58de\",\"/knowledge-medium/src/utils/memoize.js\":\"bad27ba8a734a1f1\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"68d517c84cc02bde\",\"/knowledge-medium/src/utils/nameList.js\":\"97ba86049de32908\",\"/knowledge-medium/src/utils/navigation.js\":\"9040cc4c1ab684ce\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"24de081da596904c\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"733e8f16af48a225\",\"/knowledge-medium/src/utils/panelClearance.js\":\"f72f9ec19bc16a38\",\"/knowledge-medium/src/utils/panelHistory.js\":\"135a15cd5a7c081d\",\"/knowledge-medium/src/utils/panelLanes.js\":\"361c96ff2ebff769\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"6d50c262ec2caec5\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"1b9c549085dd37ff\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"75a4a5c2194d0f95\",\"/knowledge-medium/src/utils/platform.js\":\"242345cf16f1b478\",\"/knowledge-medium/src/utils/pluralize.js\":\"6e26ab43e960b9e7\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"1735b8fe65f6e532\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"a2459c822203244e\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"1ccb1a8e883e0d76\",\"/knowledge-medium/src/utils/react.js\":\"6472e22a1a02dfbe\",\"/knowledge-medium/src/utils/relativeDate.js\":\"ae9d154d19a685fd\",\"/knowledge-medium/src/utils/relativeTime.js\":\"0de00858b9ac4af0\",\"/knowledge-medium/src/utils/renderScope.js\":\"881b2a6d696fe9b9\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"7437c369dd197b72\",\"/knowledge-medium/src/utils/routing.js\":\"d0f3d4cea4b5a9b7\",\"/knowledge-medium/src/utils/safeMode.js\":\"bd81a9517628aca5\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"6424e5eee2fd30c6\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"178dea1863656c93\",\"/knowledge-medium/src/utils/selection.js\":\"2875e832036c48bf\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"d6f08506c2cbb67a\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"dfe1bb698c524c4f\",\"/knowledge-medium/src/utils/state.js\":\"a8aa4e24d77bbbd5\",\"/knowledge-medium/src/utils/string.js\":\"ab1dce545b64afc0\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"969f17a6c4a704f2\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"0a7be6af1284564d\",\"/knowledge-medium/src/utils/toast.js\":\"7b169c08ed35fdf1\",\"/knowledge-medium/src/utils/toggleStore.js\":\"c58bc875c10942cb\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"a5c582d42e753658\",\"/knowledge-medium/src/utils/userActivity.js\":\"ee40e2fbaa0a6934\",\"/knowledge-medium/src/utils/viewTransition.js\":\"1208b41965d8e2fc\",\"/knowledge-medium/src/utils/viewport.js\":\"1490582d51cc7cff\",\"/knowledge-medium/src/utils/webLock.js\":\"cce0dba2e90e531a\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"d12f4e0afd1ce60b\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"0fd60b5fbeb502f8\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"6a292cef09c21936\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"893302169df84fbe\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"8eec1f8607d44a53\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"63755650d7385b59\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"072cf3bbac2eee41\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"c0b58fdbb18c465f\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"5ace2a78af19044e\",\"/knowledge-medium/src/vendor/react-dom.js\":\"1c8684a0ea7a4975\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"f63e99276e323e4e\",\"/knowledge-medium/src/vendor/react.js\":\"7bcebe20ba6e945d\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "b5d9d8506403-3a57b900",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"3c2f180fdeecd0a0\",\"/knowledge-medium/index.html\":\"3c2f180fdeecd0a0\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-x19EEuS0.js\":\"e667bf89b27a0203\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"1ba08c0aa9b35b3e\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CvkbhRTU.js\":\"9b9553800d6d6231\",\"/knowledge-medium/chunks/FacadeVFS-B6V5P0Tp.js\":\"2505e72d5500c22a\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-yYqyPTTf.js\":\"9272f46e496b1515\",\"/knowledge-medium/chunks/MemoryVFS-CRKlfcsp.js\":\"4fcdf61cc6a3042b\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-D-GqYWC9.js\":\"ef48c8499f0b4e7e\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BPZp-EWq.js\":\"288d6d3bc9431100\",\"/knowledge-medium/chunks/Preview-ClSX_3r5.js\":\"182aa30efac3f686\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-CQAtF6it.js\":\"61752f6b00814964\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-J_jcwTM9.js\":\"76629fba4bd8cb6b\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-D-oYgxYV.js\":\"5fb6af43e85dd4bb\",\"/knowledge-medium/chunks/freezeExtensionImports-DcYIK4Oe.js\":\"622c2d29f89af026\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-B5113GTd.js\":\"4a9a8416c4eadb68\",\"/knowledge-medium/chunks/react-C2O-PyXN.js\":\"07baec35a32755df\",\"/knowledge-medium/chunks/react-CF2bb9So.js\":\"2ac8cc95774f79e7\",\"/knowledge-medium/chunks/react-CV3HFE1C.js\":\"fc01d1e773b8daab\",\"/knowledge-medium/chunks/react-DXkw5QRl.js\":\"c6d261b30d4a72fd\",\"/knowledge-medium/chunks/react-DdyeChdR.js\":\"a71648f86878a2d8\",\"/knowledge-medium/chunks/react-DymF_9kq.js\":\"516b98f15b144645\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-ngB8mjC9.js\":\"ea15f90d8bf166ba\",\"/knowledge-medium/chunks/react-dom-server.browser.production-RyrhRRWP.js\":\"9a8d44ce324af0bd\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BllMSita.js\":\"57ec6a3a12aaf6ce\",\"/knowledge-medium/chunks/react-eoLD4pLu.js\":\"1ee28e1e4e45807d\",\"/knowledge-medium/chunks/server.browser-Bp6Mu6QU.js\":\"259c969fa1c3e396\",\"/knowledge-medium/chunks/textarea-BkgVF4c3.js\":\"f369c2e917a9fe2c\",\"/knowledge-medium/chunks/ui-Hst13uTy.js\":\"1cc6c2de032f9f13\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"390c00f6fda6fd95\",\"/knowledge-medium/src/appUpdate.js\":\"1e3b3c4cc73ca7ad\",\"/knowledge-medium/src/appVersion.js\":\"e0a91eaf33356e65\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"1675ee720becc957\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"2a080c5cc5eec3df\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"2d43f0a684feca95\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"7155717e20edc1b1\",\"/knowledge-medium/src/components/BlockComponent.js\":\"0b3592cb9985e722\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"68c825beedbb263b\",\"/knowledge-medium/src/components/BlockEditor.js\":\"eba17f4bf1932ad0\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"52846ee8bc3f9b61\",\"/knowledge-medium/src/components/BlockProperties.js\":\"ad08eb0a0c96d9aa\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"8e96afa13247ebc9\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"3ccd1105a52afec8\",\"/knowledge-medium/src/components/DividerHandle.js\":\"b9e8e84753efb37d\",\"/knowledge-medium/src/components/DraftEditor.js\":\"74ee61064845515b\",\"/knowledge-medium/src/components/GutterPill.js\":\"de5e18bd2e984592\",\"/knowledge-medium/src/components/Header.js\":\"d50b723db6e464e3\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"b90ff0b54d53e21c\",\"/knowledge-medium/src/components/Login.js\":\"ee38b01474b7728a\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"391a84a1e2ba2727\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"84b5d370839ed68b\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"02e1dfa2595d17c3\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d2ab2e84630ed51b\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"970edd8aa322b843\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"0b7a975581b16620\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"d5a50f0330c565fd\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"be0b7a208fa9adbf\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"f3e9a1bd8183c174\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"f681be2cfe592fcc\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"a22e1fc2f32e04e3\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"4a7e4a79534be0cc\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"586b2a014b4fd5a9\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"1cb334629fd27d5e\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"b122d0c0ca5d0342\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"44c6d24b277176fe\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"ac6601560fa16f91\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"2aabcd29995d97f4\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"d639b6c41446acd6\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"249d6ef132329aeb\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"cb550920c5ba5353\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"a065c05e610892d4\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"8b4ba8ed54815eab\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"07c6d9557db70be0\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"67e602ed0607f08b\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"7861238fd7d516bb\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"754c3efb304f95a6\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"1bf9fd0cb7ba4a07\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"5b62cdab3df85fdd\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"caecabbeca0bfc70\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"9bdbb78484a4546c\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"5bee159948f9f525\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"d43f522a7786ed32\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"2d9866b1d294ff07\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"2dc8d3fd5325038f\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"b78f34e94c1c09aa\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"42f9bc2b39c7e47e\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"2b219b5089032086\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"8425befd0bdd4c89\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"e0e9436bdc18444a\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"2c20df548d4f8dd3\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"2dfed94316b9f58b\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"e7aeb772ffdae640\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"2c8c81649cbe3272\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"672a95c098555e5e\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"3de46f86bd265bd7\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"38deeb19d7cc399e\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"0978c094b213d668\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"bdbbdb9601aa0e8d\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"2c2ec31063a33420\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"2943ece06edd1d0a\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"4cc1da8f0cc0df53\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"7adae2cee6eae417\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"c6ed48e7a39f63e3\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"2bdd047d32e627e2\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"137c20db6a227d92\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"754b55aa472268ee\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"99a24aff171f0451\",\"/knowledge-medium/src/components/ui/button.js\":\"c92fa4d82b623084\",\"/knowledge-medium/src/components/ui/card.js\":\"129900337b19d26c\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"0954b8db3390828c\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"954653d0dcec2857\",\"/knowledge-medium/src/components/ui/command.js\":\"08180ab405c242cb\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"0156c83608d34802\",\"/knowledge-medium/src/components/ui/dialog.js\":\"387ef2f536737310\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"ae68e5f81c14e38a\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"4052ba19b619d280\",\"/knowledge-medium/src/components/ui/index.js\":\"1d7c042e63e01f94\",\"/knowledge-medium/src/components/ui/input.js\":\"50537e79534ad16d\",\"/knowledge-medium/src/components/ui/kbd.js\":\"dce5ddc28c5d0837\",\"/knowledge-medium/src/components/ui/label.js\":\"c6d8adc42eda58dc\",\"/knowledge-medium/src/components/ui/textarea.js\":\"78298ed84cf26667\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"3da0b5028fde8470\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"e9929f8600afdf1e\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"989d5aebc05d2f46\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"22e5ced6c624d413\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"a9a78cedf7850a76\",\"/knowledge-medium/src/components/util/error.js\":\"527e38170d85ad08\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"d6544a101b7a826b\",\"/knowledge-medium/src/components/util/suspense.js\":\"bdcb85f1167b6b90\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"d2f73ea7163f3471\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"aaf01ad03331c727\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"7dadad765331e69e\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"632fa156b3184960\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"149d6b911271f903\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"22a0b2a64b6a1452\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"2a4090a7bb204497\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"21275b86492fad9d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"cc5c8d9bb9dcb0bd\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"f4cf475b39e772cb\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"acd183c86b40a906\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"d56b966991163566\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"3f43d70afcaec566\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"73ead72a3c58f3ad\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"a148545d73773f2b\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"91a8907e3a3c7c65\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"27b520756ed89a6e\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"99c057d44ca1271d\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"2ea3e675b4e1ff5c\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"5541dcd42337ad1d\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"7a6f0d3e3c45fc4e\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"3a89777aeb34a11f\",\"/knowledge-medium/src/context/block.js\":\"49700ec2d3ff62b5\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"552eda6aa6ba692f\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"5dbe769a3d6ad51c\",\"/knowledge-medium/src/context/repo.js\":\"62a1cee6abbcf59a\",\"/knowledge-medium/src/data/aliasClaim.js\":\"be1e1ad138318de7\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"3a49a848cd162af8\",\"/knowledge-medium/src/data/api/blockData.js\":\"f8023fdf03777f90\",\"/knowledge-medium/src/data/api/blockType.js\":\"89613c822e7071a1\",\"/knowledge-medium/src/data/api/changeScope.js\":\"efbd84c22d8641c3\",\"/knowledge-medium/src/data/api/codecs.js\":\"cf100b9a50c4da32\",\"/knowledge-medium/src/data/api/derivedData.js\":\"38327464a391667c\",\"/knowledge-medium/src/data/api/errors.js\":\"854d26bfe09ca126\",\"/knowledge-medium/src/data/api/events.js\":\"a869b3aca5fcbb27\",\"/knowledge-medium/src/data/api/handle.js\":\"408d65fdc28bb9f0\",\"/knowledge-medium/src/data/api/index.js\":\"1c2cb2b40587477c\",\"/knowledge-medium/src/data/api/mutator.js\":\"1b672b8ef562828b\",\"/knowledge-medium/src/data/api/processor.js\":\"e53a6d929c4a2a9c\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"40b748151cf1343b\",\"/knowledge-medium/src/data/api/query.js\":\"72643dd3fcfdad31\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"5fd070d6e42da07b\",\"/knowledge-medium/src/data/api/schema.js\":\"408d65fdc28bb9f0\",\"/knowledge-medium/src/data/api/tx.js\":\"408d65fdc28bb9f0\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"d97878e8924dc51b\",\"/knowledge-medium/src/data/api/user.js\":\"41ddc7ea9bffccf1\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"ff6df9b9385a5889\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"17138c1f12a98d06\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"431bb3ad38141aa3\",\"/knowledge-medium/src/data/block.js\":\"9c17fb939034b4d3\",\"/knowledge-medium/src/data/blockCache.js\":\"26601f543ec3f5b8\",\"/knowledge-medium/src/data/blockId.js\":\"8b2c355460314b66\",\"/knowledge-medium/src/data/blockLiveness.js\":\"dada55a36f3974eb\",\"/knowledge-medium/src/data/blockMerge.js\":\"cf8ae7a457acce29\",\"/knowledge-medium/src/data/blockSchema.js\":\"c7a3a6b8f3bc4a3b\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"a90dc0df2132c5bd\",\"/knowledge-medium/src/data/blockTypes.js\":\"8b58718fe5eb2d4b\",\"/knowledge-medium/src/data/childrenView.js\":\"2aa34e2852a28230\",\"/knowledge-medium/src/data/clientContext.js\":\"dfc7b3cdfc8f9b05\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"d08aa9e49b9a5a65\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"e3e2517867424807\",\"/knowledge-medium/src/data/derivedIds.js\":\"648c942e2afb4855\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"7add6f3016b992ce\",\"/knowledge-medium/src/data/facetBridge.js\":\"1431e775cf25b527\",\"/knowledge-medium/src/data/facets.js\":\"ee5be140a4598498\",\"/knowledge-medium/src/data/globalState.js\":\"2d56674ab49a0a86\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"e5da368085c90ce6\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"a0a65b9dc317413c\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"5ee3d1d4198f6e9f\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"2894e47655d8ca95\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"4350a6e5971c5ade\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"59ad8e6f718319e0\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"c59cf6ed3be25db5\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"0c5d189c8aadd57c\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"524c237a46ddb1cc\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"93812bd849b866e6\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"31f5bb7d91e9d592\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"7caccf1485db7ec2\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"d36658c64c72766a\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"8133399d80c86b01\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"bd010a718f1702c4\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"f8875e57c20ddf19\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"544f495b550c2eee\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"d44fd43301c71d4f\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"37f2d5b119c2c7f0\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"29de5017c9d9f7de\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"31d388c9a0f019c3\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"57247457251905db\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"5196bd36b773ee89\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"c540fdfeeeef3d85\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"b93bcd3a664d6817\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"eee80aae9c121a11\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"c24d96ca14830255\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"c70748d3bb5959eb\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"c1b1df6901a7020c\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"686495e1627a8c88\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"fbe7b7c32366d1f5\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"3e540c60797a1bbb\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"f3c44ad999be2404\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"23b5d5e670451fa8\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"e46fdfd160a54d4c\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"f8c7737b9a3f3b77\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1c0c16f001417ecd\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"fd2545a9eaa3eef1\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"9ad4bc67856320b5\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"6d666caec9279a22\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"2be2c3be7f3f4a9d\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"d520ccce3b4ac93e\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"9ae1d0651430e265\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"2d97c60dc7b30817\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"dae54e3e4e3cd901\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"1e178ab5c5feb4b2\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"d5cc197823a0f4dd\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"6087e298910d8414\",\"/knowledge-medium/src/data/invalidation.js\":\"2c8ac0d2206a0321\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"0030630f04a61b7c\",\"/knowledge-medium/src/data/kernelPage.js\":\"a8376efe6b8e646b\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"6dac83f734ece1bb\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"a644e56601027d29\",\"/knowledge-medium/src/data/localDbStorage.js\":\"eb36aba753a4d6bc\",\"/knowledge-medium/src/data/localDbVfs.js\":\"95f019ad31110a91\",\"/knowledge-medium/src/data/localSchema.js\":\"ab0649c96a6a45aa\",\"/knowledge-medium/src/data/maintenance.js\":\"365476d3d5f1a7b7\",\"/knowledge-medium/src/data/mergeProperties.js\":\"1860c8efb00ae7a2\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"c5037e60a118e606\",\"/knowledge-medium/src/data/migrationsPage.js\":\"f99fb14d6f914b0a\",\"/knowledge-medium/src/data/mutators.js\":\"08c9eacd18bb0540\",\"/knowledge-medium/src/data/orderKey.js\":\"a9498b1d21e35145\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"14789fd2bb26992a\",\"/knowledge-medium/src/data/outlineSurface.js\":\"490e1c80be6cb885\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"89ca34930e60eb28\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"a7fae1cc1f141d13\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"f996c686d6b33c29\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"37c227c797b1ffc8\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"5960a2261822222a\",\"/knowledge-medium/src/data/properties.js\":\"1a09e78cc229da45\",\"/knowledge-medium/src/data/propertiesPage.js\":\"56eed6e69740e133\",\"/knowledge-medium/src/data/propertyChildren.js\":\"f72f93712c5caaee\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"a26190a96589a965\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"a17f762a7359a4ef\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"570bb6471535acbd\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"6d5cf04ebc539845\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"909c3380ce10a83f\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"c951a8386c9de41d\",\"/knowledge-medium/src/data/propertySeeds.js\":\"aad39fc5623941e9\",\"/knowledge-medium/src/data/recentsPage.js\":\"aa3076cd877eb017\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"e2f3ef1562e3754a\",\"/knowledge-medium/src/data/referenceBlock.js\":\"213249fbd7231fa8\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"a09a3591a9692991\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"5527887d96d5db2a\",\"/knowledge-medium/src/data/repo.js\":\"b0e2ea2446c6906d\",\"/knowledge-medium/src/data/repoProvider.js\":\"be14f3670bab2160\",\"/knowledge-medium/src/data/rowProperty.js\":\"546bb78928a85b64\",\"/knowledge-medium/src/data/searchFilter.js\":\"8838e7ae99e447ef\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"8f9ebea035fcf757\",\"/knowledge-medium/src/data/stateBlocks.js\":\"4a8d9a34a9d077ab\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"bcf31d76e69d4178\",\"/knowledge-medium/src/data/structuralInsert.js\":\"a0caeff8fd2dfdcf\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"2191d32adeaae27d\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"16491bfa13d2807e\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"6f8d095f83b396cf\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"a22444e4033f65bc\",\"/knowledge-medium/src/data/targets.js\":\"945ed60ceeb6c19d\",\"/knowledge-medium/src/data/typeColors.js\":\"e89e2b2224d1fb8c\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"e566be9c72e3f497\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"5f2fea3118b801fe\",\"/knowledge-medium/src/data/typeExtraction.js\":\"b2fabfb81abbde19\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"3e03de97a001adf7\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"4263196c930e97c4\",\"/knowledge-medium/src/data/typeSeeds.js\":\"35d61e39fa98c49b\",\"/knowledge-medium/src/data/typeTagger.js\":\"d1e7464b9d0c5f0e\",\"/knowledge-medium/src/data/typedRecords.js\":\"d97b31c6faaecb50\",\"/knowledge-medium/src/data/typesPage.js\":\"a5d38e3e56a60cd0\",\"/knowledge-medium/src/data/userPrefs.js\":\"f79ed50ac9ff1f3e\",\"/knowledge-medium/src/data/userSchemasService.js\":\"93a71f827bc19ae5\",\"/knowledge-medium/src/data/userTypesService.js\":\"70be8e9b2e4a296d\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"e0b75db1ba51543d\",\"/knowledge-medium/src/data/visibleChildren.js\":\"d1aec8a87562f0b4\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"8aeaaa7af3e54219\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"01f3ba07051786c4\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"7bb3ab16db44319e\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"a8eca64170522ee9\",\"/knowledge-medium/src/data/workspaces.js\":\"58fc09407e815ac9\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"f9b5aeeee7216a5c\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"40fbe18b88ca45b6\",\"/knowledge-medium/src/editor/atTrigger.js\":\"435a5dd2e78d7522\",\"/knowledge-medium/src/editor/autocomplete.js\":\"6104db2fceb72f32\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"13f26a54e6560aa1\",\"/knowledge-medium/src/editor/contentFlush.js\":\"5ce04cc7bbf442b2\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"7f31750512398214\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"1f159c36ba7751c8\",\"/knowledge-medium/src/editor/insertImage.js\":\"a39944453d302946\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"4cc7c162f83c7898\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"fe892a22502b5698\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"aedbdbf93c2e714e\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"97a869f2cd21e88b\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"8f5b1b21a3ca487b\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"32c7e8ab90454bc4\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"4397049b37c104a1\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"0a8ad8081eb696bc\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"74e12e2f20f6fb28\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"814bcf8442117ada\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"4f2443da358433c0\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"74491b1bfcae68f8\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"9d4a97547663f7fd\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"65ad1257103b7218\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"4951d52ce12ffac7\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"4d8994698e2c9144\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"f05db42339ffd9b2\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"c38ffa5c8f1344a4\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"387f9c128aa323ad\",\"/knowledge-medium/src/extensions/core.js\":\"018760dcfa7fede0\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"fd20d0729510b3ab\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"eded5d1403764f5f\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"8f6cc4a8bb42db8a\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"2681d3cd549d6b75\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"b78d7efc7d0a2991\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"ab60c9edc2a72fd6\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"653fec91cd4056d6\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"4ca67fea456c6b09\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"05fd2ce58629780b\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"0a44a81c239e4a50\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"25b5795eddec9d07\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"b0aa6f9f94250dd8\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"17a07f6f47bc662a\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"21d5df3220474ae3\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"10cf23c2b44e7631\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"65b1f0c7a1e9020a\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"7812668b5928dde5\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"dff561a0bb99021d\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"0cddce422c193f92\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"413c02b35e848347\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"a75fd202c4eccc2c\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"a57dd4a34d53d15d\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"a92787e9518800cf\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"c226759e11498581\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"45b9797bd6b41449\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"8b0aa0e6f985f110\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"e3ded2dc2a2f5df1\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"9f6dbd91d3941fe6\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"1a9c98a953d90a71\",\"/knowledge-medium/src/facets/facet.js\":\"b430d9f2389d1d7b\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"fd971db5f5245615\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"93ef3929d6213d31\",\"/knowledge-medium/src/facets/togglable.js\":\"23470342033877f6\",\"/knowledge-medium/src/facets/variantFacet.js\":\"eca4dfe82a5d1473\",\"/knowledge-medium/src/facets/verbFacet.js\":\"cbb3f098f446ae17\",\"/knowledge-medium/src/hooks/block.js\":\"f902002627bb14e5\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"874b0f6546474ac1\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"8f9c5d29e4f8829f\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"6ad81e3add6a1581\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"c2b31afa93f79efd\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"9eed9a88e5020af3\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"432de05b2220ef21\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"ff70f0826cb7d9fe\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"b6a724c3eea98336\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"f20f85660ff5c0ce\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"bcf07767d2ff8c03\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"a59ed86b746002c5\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"8900a3c91615ba6b\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"3d4b965214b07c0a\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"47da82b5f637955f\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"c4dea26e7cfd91b9\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"18461a4286ae8156\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"565067a101174088\",\"/knowledge-medium/src/lib/utils.js\":\"6bdfdf34eca8317b\",\"/knowledge-medium/src/main.js\":\"9d61b71911b183ec\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"a4141f3fbb50c188\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"b62f4577b3d26333\",\"/knowledge-medium/src/markdown/context.js\":\"544efa6e4caafec5\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"1c9405c288240460\",\"/knowledge-medium/src/markdown/extensions.js\":\"fb556cc3efc81871\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"a69dccd096e4d5df\",\"/knowledge-medium/src/minimal-editor.js\":\"87c67a671f9cc501\",\"/knowledge-medium/src/paste/armedCut.js\":\"11f779f24aa5231b\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"ab4a8943e5d201de\",\"/knowledge-medium/src/paste/clipboard.js\":\"ffb7f35ee37f425a\",\"/knowledge-medium/src/paste/decision.js\":\"f686aced99c0fe42\",\"/knowledge-medium/src/paste/operations.js\":\"ebab5907fd323a19\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"257821bc77933ae6\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"9e97838298dfbe17\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"67ced451642a77a0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"adba03964a8af674\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"ca7e4fd27718e94d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"31345020cb6707e1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"e1488d0e6cd43422\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"767cadc558006b16\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"87876d81bb10ae8a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"82bb9edb56762232\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"ac2d8877db228f3b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"3f70a2f0e7e17404\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"af07ceaf1c93e78f\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"97fa3d700f018e57\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"3644b9e325077c42\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"bbea265636171898\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"8d2c14968c45121b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"5a9fba98876a9359\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"4a11dea7abdf880c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"eaf045b8d0ad2cf3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"3a7190dcf63742a3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"459cc2e9714d3c21\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"d8bbeb5c353e69b7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"89c2a245ddeb5965\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"8e79c005a0969994\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"a1031bad7dc7c828\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"16f352066e716fca\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"b1710238d4247a04\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"e2de77915334200a\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"72bc312e3ea763c9\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"01f366756c509b9e\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"fd5ce64e86fdb692\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"a232757d14526661\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"0646ecad5566804f\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"7cc55804ae7cd900\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"05157038c78a87b9\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"8bb18e193f8f2ee8\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"0dc886d82795235d\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d9bc923c1b340553\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"73c4be44e9fb6bcb\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"61c9661b43934733\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"910559603db55427\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"02fad49a3f094c64\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"e2927fb0d5fd41a9\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"fd37ff810f6f046b\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"db127675ff11e9db\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"a7cae7576ceeeab9\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"bd4cd18ccbd5b7b5\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"7bdf05e7ee832217\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"5b44a008ebcd56bd\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"0fd674a1a2b430ed\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"508a0a16df3500a4\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"25b0d0d4232f744f\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"cb11d729192fa77a\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"0cf80043bd9cf4c3\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"c5a8ec268412f7a7\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"81eb7c3adcdd104b\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"6d485865ff998f29\",\"/knowledge-medium/src/plugins/alias/index.js\":\"240c8cb8e428026a\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"69a820c8a7678c2a\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"beee9991f66ead21\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"b06e84d66f92ac54\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"41b8fe18fa33145c\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"3a9a3332820aeb7a\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"f05a9c481a91aab7\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"1321908bc7e46661\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"8f08cdeff02d7063\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"17df84eff8355df2\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"2901f0076414e088\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"f35515ce168830d1\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"78e19035e4fe5d02\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"32a1d929dd741b12\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"df18fd5c662ca9b4\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"63841a31d7aa7757\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"b391af11e7c71f90\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"0fc2647310e7c347\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"3aa70331408f5f69\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"f6637f2960b7dd67\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"950fec6a5082ea63\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"9773bb8eb30fd1eb\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"7164b26bb9331601\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"3033785617773cb3\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"50ab9bea32c4b5e1\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"03913b7642c456d1\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"1ffa91c85a6ae7a0\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"b7e1681e9ccab299\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"010133abc2e8f628\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"05b142712d0c314b\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"fb13776a0fcd3296\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"7c84f9085f6107d6\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"b229b51913132ddf\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"04713a3039959417\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"719f4d8cdd536d17\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"f0c540c76130d453\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"e25aba384cfa4034\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"23f10547c9c0da6d\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"06d05cdea6d3c263\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"ad9996fd6e3c2515\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"68697dd19d9caf25\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"9e3cc32b57d2253f\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"bc47ed9129cbdf85\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"6b4af07035339e12\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"7411555f1351a776\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"58e420e1fbc1a0bd\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"8264943ede9bd45d\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"8b3a86532ba3d114\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"d7edcd0791c838f4\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"1f4a8322fbf40f59\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"fb6621b13dc24d88\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"433cff8f46f3760f\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"d2404b24cd5d6f34\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"01882a34d9573b78\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"84471fb91dd1d2cc\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"9345de47b16bf999\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"93aa02767496d487\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"a0f722e1c2896833\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"b8a7647655ba6d0e\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c9e16e9ac7b395f3\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"72c00f00ffe7bfbf\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"b97f547e154f153e\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"4669a7be793569e5\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"940efbd60633b4b5\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"f7694253ea3758b1\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"895cd85b8cb46820\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"26645854327b0aa7\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"8f343b82adb7b917\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"f2574c275f68f282\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"c03cf03e53e78076\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"bca79cd126cf05bd\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"799be725324da79f\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"ce22a82ed07f140f\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"a99047504d0b86ac\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"e4a2e6cf394e6b75\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"336bcf13ebcaa42d\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"51a6b15f3a70dc65\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"39e15f21875f8de6\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"396396c665595d11\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"d006d024bb6b0ba4\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"304de04fd87fdbb8\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"4aa713332eb442c6\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"fa199af1286cf4d2\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"daff0371579a17d3\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"76e54d15f9b1be9c\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"0a996d4525681bad\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"d5667579afef95fc\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"40a21711f50bba15\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"391042fcde99edbd\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"4814b466f327aeb1\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"68e2a548d8028a2e\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"33bcaf56276e7d5d\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"835643930396215b\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"ae0cf49fc4dd8439\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"d3bd3bc37e361d0d\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"6565f76f357e3567\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"2b8386ad6358db01\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"c6da6630c7b0b3d6\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"b2da88e002074dc5\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"f5123a289cfac488\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"3cdec18a921764bf\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"1b34906719f3365a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"a589d2f9ac03a81e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"1f599d5cd1e35f3c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"cee96a1eb6cfa9fd\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"9f3e03663e137ca0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"264aba74abba3a80\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"9db7f1b95d18231c\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"348a7848e17a81a3\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"ef6928cf25192067\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"972449a8492084e6\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"3616c6858c3e2c46\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"a41562cbe50f822c\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"3856799c5a825a91\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"17689b6113feaa2c\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"fd1f1458845e9217\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"40c433c3fe0ed1f2\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"4092cddbb1458e2a\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"3afe4d11236c42ff\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"4955e035391291ed\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"58b02e00aba3f47a\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"4bd11fdf5d09ded6\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"3752eff0e8cfdf6c\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"171775fa1af44a4c\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"1b9bac9609e68762\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"bb4717093f782609\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"1bed5614e3189446\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"ca6283e23016d8fa\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"0a9cc7be2c5213a2\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"0a4d9af92108fba6\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"785848e8808ecc2f\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"e0449efe6ccab502\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"23ed3b7c28b27c26\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"3a4743386fcfecaf\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"ef1c9687313d9eb2\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"e9cb80aaa0db1758\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"7eaf05b4ad79615d\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"2f32b817ea4a1839\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"915eb76963e416ad\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"9765d967c6ef2802\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"01568ee8063161f5\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"747da03d23b032e7\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"dde250bc6a3921ea\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"73e050706390e758\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"5b377d7bd13cbb94\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"2baa2aa30ce3379a\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"94d2bc6b60746e3e\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"0b11d69ed918d00f\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"94960636587e25e9\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"fbcb3925d6e8869e\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"c2ae3978b72da775\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"65738d1e50e731cf\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"833a5d999a409d93\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"2f620bb8749bb882\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"0200bd77886fa21e\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"5abfd375e86a58d0\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"d5d0f67bf7dacba5\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"830f50402a9b5387\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"ce8308017d91573a\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"6c65357f80f62959\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"da782f2839ac034e\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"42c60cd4e0896741\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"707711816de07cd3\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"39ec19e8fb5891b7\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"23d62cef4e49ac28\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"cae7eaab29451611\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"7c5ba74516cb0946\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"d18111c0d0fd097b\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"ab320450fd355757\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"6a6430eeda0b448b\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"85c4f4ca1da914a8\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"48942438e2161b0a\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"497a9b47a775742d\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"584573a486de3004\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"a47df4841e51010f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"0fec41eda9674ca0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"5f7fe5c47211082f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"a032197e41391ea0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"61fcbd2b876dd7f7\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"d9b38d58c3dd2a63\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"c64e286ed0a28cad\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"10d6866eae18e535\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"51cc127b631ba479\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"b4854e9039ef804b\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"3f822e77c979f503\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"725929d6b047d643\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"52d8ceece3f2ef2a\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"e23e9c69fb198196\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"0f9f9650c95bc4e6\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"609f0128ce4896fb\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"98a5f751dda22a74\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"14df2cf1e8d0a4e9\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"17aea32f7c0215f3\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"6196ab3e8e1b1064\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"077bd9124e002a19\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"7f2d769521fc45c6\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"04069b1ce81665d7\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b395fcb45ec0d191\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"6d182ebf9910d34f\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"2dec83302fa97c7a\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"8d3e7149ea8e9f12\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"bd794c4df84e2258\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"d686792d022b1920\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"f767fb48412ce1ad\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"9865eb4aae85e857\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"84e0a1f33bfb80d2\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"863b115560bea34a\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"0c37535380ff4032\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"7a20636e4807e5e1\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"d401a6009a40f292\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"1b86a964c800a7f9\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"1eeee4dbb826f486\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"53587c030aaae069\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"3f57fcda2624ede2\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"f967193f2171d341\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"caa308ea8bf4ffdd\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"cc9b1c828271a4af\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"b2ecd0e56d88f391\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"3c9a2f41a6bddd9f\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"741cdb165319fac9\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"bb12316adf07751d\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"65b8089701ad125c\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"abfaf82af5391955\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"31d865c408ccc9f3\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"3f241ae58611b780\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"9b5e1ea57cb32c12\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"1bcd2a45f85830b2\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"bfe10a6678cb124b\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"3bf77839ab186229\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"cbbfb92e50a5ffe3\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"13abe830fb4d4b08\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"0b6102ce0e1582db\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"be56365664383734\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"4b5ef8cc1f774632\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"a3028c6c682de485\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"57e03f5bb0364440\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"f5157cc7cabafb51\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"a20dc9a41502cf2d\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"d2c645bd31c537ae\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"4e84e55420bceb70\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"88c6ba2cb10a13f2\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"76571308265ee413\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"66a6708ab933d995\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"2692548fc56b789f\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"3bafd8e10680a132\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"89c72b4435fae7e4\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"6512264064091e76\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"aa9d6a407ed2940f\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"917f54158c38cdad\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"36e96810e77fba42\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"567f47e3cce45c30\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"f28fdb0e2e9010db\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"3a37feefec0f90b3\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"4b599d94790ce807\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"1b1de0a5f302d40c\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"76ed221b7145b219\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"3351e5d6b61dd3ba\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"e18decc1101c7ac0\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"981ade1f161129a2\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"bdc4e277243a27d4\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"875f86f0cea6aaa3\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"74214a2c25e2ebf1\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"74d21aeac9c7cdc8\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"2b7f3a9bc4d9b329\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"9f7bada8728d6c41\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"443410ff374c9b94\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"e8ae010db1a77394\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"c9b08b0fbf20c53c\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"c185629d2efc11d4\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"014260a04c4a25cc\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"91c6b12c21a4ee29\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"d003d93ed82e25de\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"a1c69704c7fc63cf\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"3e125fb1d85f29a8\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"e589bc82357690a8\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"7e8a9548bc13fe78\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"ba988adfa2ab471c\",\"/knowledge-medium/src/plugins/geo/index.js\":\"82087f6f87afde9e\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"2710d3a186a4ed07\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"c54283e93ecae432\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"404041b044074b19\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"587a81d3b1048f45\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"fc14cddbd0edaa36\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"821f2ff81537be65\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"a21c6f13ab8bb529\",\"/knowledge-medium/src/plugins/geo/query.js\":\"27f74b692782c9da\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"4b48a6b36ebcae26\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"cc5b115d510aa0c2\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"166b52098e470f79\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"44291fa97e18bb05\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"c606199f00db785f\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"1e021e6f42b5a041\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"a501a6ae454f4a91\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"08114e1039d755be\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"011dc54875301937\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"19e49a2b93e97f76\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"d46aa7584837fb18\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"6780e2877a9fa6e6\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"e2ff564d0d9d0c59\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"07ea2e52835c06b8\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"a6ff6cafaca09a7d\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"828ca9cc2749f3af\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"e059d1cdcd4109df\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"037b7a83281847c4\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"24b9bef6ee0423b3\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"5dfe6d29fc116445\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"b0f07355fdf5c05b\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"df36a5682c042c3b\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"15b39a23a44bc58c\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"72fe13b580585ad6\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"a7067cc1ffd87dd0\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"765170a8503ace59\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"fafcf157097cf9f2\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"93bd2f99a760708c\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"c5ec1e45f7df27fb\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"c9986a575ece5c1b\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"4f7c8876d8158126\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"e29543fdeffeade0\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"d1195a18333a1d88\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"f6f0503f224e0ade\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"3cc8e188d23b6d95\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"39661c9748e0cced\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"355aa6e4430fdcbe\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"4dac456c21ae2e5a\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"8985cafc346b030e\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"b8b1dffab0b54b27\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"82403a7855f8f596\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"defbb4f0ef750398\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"31fe748469357ad5\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"69bf4cdb6d955595\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"a4afb5f483aead9b\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"0bdbe43c4b00bfe3\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"d2a1405caecd63db\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"610c3ff9426b98cf\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"09e6a8ba2479cdfc\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"3deceaaa03085255\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"2c84500430899685\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"65676ea467a87cc7\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"1638f07b3b8c521f\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"e93ffd45d4980dcc\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"de555c54e64d38c6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"c34d58322397e932\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"647d80be51bb371c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"54be0171b090b1b8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"047435b655bae236\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"a2c9bb2adc7710ce\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"e2309bdee7ad2bbb\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"41665cf9070e900b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"baf69e437f834b7d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"c057b67e7a5b4250\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"bfeb0afe32e862d5\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6bea3d333a1c87c8\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"03325d7ce0cc3eb4\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"638a7dff7fe4aeb4\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"6f14bdf77573d582\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"9af6ff31dfb42a33\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"ddadaae86d6e7d2b\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"ad0c84a7efc55d6a\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"135c416a41c65eba\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"5d5a183aea7fed3f\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"147c00e3a30b2123\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"e5384067e730724a\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"44d513eabfc1a620\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"969e71ba6d0ddd13\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"aa77c8d539465d42\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"6e616ac1f48d1fd1\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b4f63a4564d51075\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"3990c1bffb4674a8\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"3de13c6754557346\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"548a184a98449422\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"d3027e0a280d690f\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"a17d6c0752d16adb\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"ec9ec1fc16c45176\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"2aa3a40e0bb3a4e7\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"def13988d78f9afb\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"9dcd17ff8b6628f4\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"17b803562156dd14\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"c0f9dabc08acc599\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"c2f3a75eabd95e17\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"7fa2eeca5a12e352\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"f2184005b2b4d3c9\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"f866d2ab85930830\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"0607827b94b1bf36\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"44a597a8c44e6c62\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"96db4107ba90d283\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"672b09037a76e116\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"d71cae4507b1fa0a\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"a7c231dbd94fa0f9\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"08668e8c51a78417\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"cb8b4ea075bb0338\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"40b5bfc4e3669faa\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"44e4a5b90badfed2\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"a68b02210f3847af\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"f486c057090fa6aa\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"19d412e034d70b9e\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"4b2605469b0ad858\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"a6d5498d281c6fbb\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"a4be6474604805f2\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"37afe59a656cb614\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"745e9488537b8215\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"0af8cb5604a2463c\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"63a8f5a690b2f0ea\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"505d5527a048f166\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"d0ad1a903ac741f6\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"b2317cefe16417bb\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"c4692f986628b65a\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"a6684363b1b1c9f6\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"e085017d96589557\",\"/knowledge-medium/src/plugins/recents/index.js\":\"36d3bee402b8cdde\",\"/knowledge-medium/src/plugins/recents/target.js\":\"bdc318c4268b9d80\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"717dbbf10b138cb4\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"342a92a8a0acc519\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"149c7f102a5e310d\",\"/knowledge-medium/src/plugins/references/index.js\":\"1665947feb96ac25\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"ef7e331c425892d1\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"3da6a4d0b68628aa\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"60169ed8219bedba\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"134953bdffb73fea\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"9a8804d46d20bb70\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"467ce4a46bd52f83\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"e099d898884bd555\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"61e7da939b40adb2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"5bf4acf266b1f9c6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"531f92cdb2f7225c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"014e2af50de606d1\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"de45b65b1cefa772\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"ff34b447177edc89\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"d2c43543bb67a94a\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"b383b24e1e65e0d0\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"1598e9acbfaee2b7\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"9f3c00d68c71a2e0\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"8d7c8c86c3e6ae6f\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"a37b6cda805f7b46\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"61f180eadffc10ed\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"c28b9582c2340590\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"cebd1b3a1585a198\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"e1e8d78e829105f6\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"36d3b9ed3a4dc36f\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"6175f6ac517bcfc4\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"f51fe6ed5e8cfe11\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"31e62f20586e6f55\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"57eda065e4067f27\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"bc8a8fb4dbc04042\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"3dd434cb8b62ecfd\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"3826e67b4e018c10\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"015099dcd0e8d605\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"7e6599cd9ea45190\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"b6365b6149985c47\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"d135a475e8912802\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"1a3fb720f1368635\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"8998ec83a0bcd6f6\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"2a565d865caf369c\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"371508fe0ff39916\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"ca2ca62c90be5823\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"269c7d867631f25d\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"0fcc5b2e26c205ac\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"8576f3c8d273705c\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"6580e11bb470e632\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"6e91e9fb34cf43d7\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"02be0ab4a293ed8b\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"eeded78e025b960d\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"2105c65fa53e9438\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"bb0e580a9fe5daed\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"d186b1a4e7f10e40\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"967cb76e88196c20\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"fe73394c73f0f2f4\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"07f553ebc8af5b95\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"2820aac33d2c916e\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"66634290e286722b\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"2cf04c776c7c6c0a\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"ede93675a00cb132\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"baa2123f47a99b9e\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"0090948c807d9c8b\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"7c9c851c888ae1d6\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"b627e1bab4a233b2\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"01a272fdea8d6978\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"56509ec3f286f6d7\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"2bf59d1cbdad5742\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"5f4fe55eadf3ae64\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"c53960254a0c1323\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"8528466a74a42a8c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"193b7ee3d34e9b33\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"e385e05168d82614\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"5667fc49c6509789\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"2a6b106c2429ea42\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"ea71d37f06f10fc8\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"68820152eed99f14\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"e33581cc0dbb5b76\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"ea88160f784f5e2e\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"7c59e6c8037005af\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"fcd7d09cbd34bbe4\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"ab73d22f745aaba9\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"b6cbd23b19808334\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"c162f11ad7be2b1c\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"ddf3e12732d098be\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"9ab0fdfef9f1a5c9\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"6ea2929688ca9a60\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"7da2e1d171770f93\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"2aba6535501e1e6f\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"e9cfae9e1cb141eb\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"29d27278cffdb095\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"a1d3c8c4efd39785\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"cded12e0ef98c314\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"12291b1d00264cf3\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"e69a0852611810ad\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"353fb17ebee944a4\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"c40438f19f380b26\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"2df6d36f5edecf30\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"014735b4cf0442b0\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"e0c7491288cabee8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"2a7c63d1c316bb2b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"86910a60b119655c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"0db5be365b070c47\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"fd34f10c02e2e30c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"a4cd3d841c080f57\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"f0e7e07f98362df4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"84c0cf42af7590ff\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"1ff67ed08a6949d3\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"38400de3bbc54d28\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"7cd441f8049c5a77\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"8fae00e5ebd9e89e\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"37811bb2cc708143\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"6541999f792691fb\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"2b42ea7d99ddc293\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"9927e015bac3146f\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"fdb233352b6188ac\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"da98775d74a725f3\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"5eded31e5fda1a34\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"bd66e46d64d84a2f\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"a223a327f7159e6f\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"1c24461c6b554a5e\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"cdcc1f506fe928ea\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"0634e2e31af45b12\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"6fd9fe3a73907104\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"6454e22f1c3ecf15\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"deb036151a2916bf\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"3cb89e4fc5a06ad8\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"3740feab219ee073\",\"/knowledge-medium/src/plugins/tables/index.js\":\"950e405ccee2edc1\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"12184c17297417d0\",\"/knowledge-medium/src/plugins/tables/model.js\":\"3f9d1714643c7b03\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"a41609dcd4d7475d\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"ba1fb466b6e15802\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"f20a135a9a99934e\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"9eb50204c86ddbec\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"43c314150c3d41d9\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"e4fd1d2134dfd869\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"b8403cc59b897a1f\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"08566363c98ba39a\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"8045aedb142a1366\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"c9a2e31845d1d32b\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"928dba0d9e5db3a4\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"962234637f25c85e\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"af09a9cddc95a578\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"559300f098446b9f\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"0c3da9b9c39afbf4\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"b1551aa33fb22a36\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"c68becbca8c3182c\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"048338f221258864\",\"/knowledge-medium/src/plugins/todo/index.js\":\"f346dd09be99dcab\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"2d48d1da57ad4b7a\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"4ccbded5676a53c9\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"3ec1e8d1b11c977a\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"4e2a1d4ad93255b4\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"30e88dd22c7d8e76\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"6e38381c9ebb0190\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"3c90c23beb0e0a3a\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"753e5ce6204715a8\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"f6364c021eae3c65\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"089df98c31d8b5e5\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"4c5ab7c6c5e618e9\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"244272f320ff3e03\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"37195d3b3dabe2e4\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"5cf4c11aebc707d4\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"e47a475da367f452\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"35c0e25f5349aaf2\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"456d420731c8fa2d\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"839086e2112b6045\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"6f1567016b7ed3ef\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"c8644845c79bad1e\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"6f301dc57b533eed\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"c03cf4b201dbe493\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"772df5199478f645\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"b594e5ff00680056\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"b7f6c98b2b4b3baa\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"75310e3042878b0c\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"b9931a15311937f8\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"afd135072f76935b\",\"/knowledge-medium/src/registerServiceWorker.js\":\"a41872f734251b48\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"9674ae8f47d30d4f\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"2b7b3850bd320bbc\",\"/knowledge-medium/src/services/authStorage.js\":\"b4d5cd37b150fe44\",\"/knowledge-medium/src/services/powersync.js\":\"9f53c41c853846b0\",\"/knowledge-medium/src/services/supabase.js\":\"1bfdadccbecbf558\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"48ff77ebf90467a5\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"adbe767075ad55e7\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"43e52e0b1c2eed71\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"b743658c9fbabc7a\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"ece885ad3c6e2f3a\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"6eb53e99fd8725b1\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"4c3f20d1984f9130\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"a650897aa94d28f8\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"7980a844229493d5\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"d6c9c7896db12192\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"7d244b476fdcfcdf\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"9452e5290abed624\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"6ba7ebc68e7e8420\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"e9c60b5ebe87a990\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"4ff2577971138b9f\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"2f8154b424fd111f\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"170611d95bf1bfce\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"b13f2f58d475a6f2\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"73670677fc33b146\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"654ca5c05a2769ed\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"af5599236c018d9b\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"2ea90585f594059f\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"867695c3ab7a06dc\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"c0a5f461433e610d\",\"/knowledge-medium/src/shortcuts/types.js\":\"7973f57cc356681d\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"e332b0e2d5d80936\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"65e7430229a7af3b\",\"/knowledge-medium/src/shortcuts/utils.js\":\"5c31c585600f15d8\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"e0e695c5fb16f9ce\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"e30f92eb9548d3d2\",\"/knowledge-medium/src/sync/byteTransform.js\":\"8aba79dbd2386c75\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"3d9bda40dd201d19\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"78941b22d5f31fdd\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"27cc97f347b79010\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"29edb007464b2eaf\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"6cf933195521572c\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"abfc456dde042093\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"0cc605fed15b12e4\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"1d7ae79bc298e95b\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"d9d9f59d98b71e58\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"4faa493592e4997c\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"6f48688003efd77b\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"f8e4751ca841795e\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"a33f34ca8b94249b\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"cf7344edf3e516b8\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"f30189169bccace0\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"c377f78b213433cd\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"a26591c6223f8f06\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"9c941e8e5e577428\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"e50a38ce5cdffbb0\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"e406ca7a7a752d78\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"7466d7bce0e580d9\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"54a1fcc16e446f69\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"f35db0e145865139\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"062decceeb685ac9\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"30b563374ada1d81\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"31f560add2a9f4ba\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"03eac4ba705b8fd0\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"35bfd6aa9eab03a6\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"719aa68d74e900dc\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"1c58e5b401073e08\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"16cf7651367d3bed\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"dba3fded72119a49\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"ca56771d83ae9e7a\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"b3812308575e0449\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"676e7035495968d6\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"a5aba7db33b215b3\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"f2e8650240b8b687\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"9336709409cd5716\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"4aeaadf936873275\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"448e34502355d1ee\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"2cc0a22e8ae15b78\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"9d4d22de64a02133\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"bed82be72b11f229\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"c3bdc6e5540f3a88\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"f6cf54011b5c7023\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"fcd2d76455221acf\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"daf0d03dab1cb423\",\"/knowledge-medium/src/sync/transform.js\":\"52fb3e3ec15c3f7c\",\"/knowledge-medium/src/themeBootDefaults.js\":\"6019ca3923be0bb3\",\"/knowledge-medium/src/types.js\":\"3c127b07999b373e\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"3b1b91bed0ebfe52\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"0c0303ada79e41b5\",\"/knowledge-medium/src/utils/array.js\":\"0df8cdc360a506e5\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"fe1c985f4cd5d8fa\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"af199fc4abf50ace\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"148a4890f1dc1da7\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"00b05337d2447a7d\",\"/knowledge-medium/src/utils/callbackSet.js\":\"284d29fae6e0b8d4\",\"/knowledge-medium/src/utils/clientId.js\":\"9907239ed51b50d9\",\"/knowledge-medium/src/utils/codemirror.js\":\"28a062b527fd7c2d\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"055f2c271e0cebb3\",\"/knowledge-medium/src/utils/copy.js\":\"c59d853e53fb372e\",\"/knowledge-medium/src/utils/dailyPage.js\":\"dc6f02295c572559\",\"/knowledge-medium/src/utils/dbForensics.js\":\"255c00e2709234a2\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"cb896cb30bebff31\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"3d952474c42ad519\",\"/knowledge-medium/src/utils/dialogs.js\":\"f7fb0b069e71d907\",\"/knowledge-medium/src/utils/dom.js\":\"d21637c38815e224\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"445ccde838034cc5\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"aaf70721350c0bc7\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"de5d19d900a4da07\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"e0d2cd7e797ba3e3\",\"/knowledge-medium/src/utils/flipSlide.js\":\"cff3ad531e627d8d\",\"/knowledge-medium/src/utils/fnv1a.js\":\"2f44ad9cdc0db788\",\"/knowledge-medium/src/utils/formatBytes.js\":\"f0a472fcc50176dc\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"a29371c8340b09d1\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"79f5239543b34a05\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"98db2b20e55719e6\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"41f9cde19c6a5f6f\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"a5a59d593eba48e1\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"9cea71f7e4575928\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"981b45195c2d9bb6\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"56dd51e3d340befb\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"396ef43cae26f224\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"f72d81f7f813bfbc\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"0569b7ad76da9d95\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"a618232b3f99e2c8\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"086462f049f7902a\",\"/knowledge-medium/src/utils/markdownParser.js\":\"ea6843196a5bbd1b\",\"/knowledge-medium/src/utils/memoize.js\":\"cbb98809088745fe\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"9870fd6e4f7b18a5\",\"/knowledge-medium/src/utils/nameList.js\":\"b13821ad03812ad5\",\"/knowledge-medium/src/utils/navigation.js\":\"055bc2fc3c2880fd\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"13f0be5162958ebd\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"b9589aea60b64792\",\"/knowledge-medium/src/utils/panelClearance.js\":\"c267be71117eb9af\",\"/knowledge-medium/src/utils/panelHistory.js\":\"c6fff47266a1f63e\",\"/knowledge-medium/src/utils/panelLanes.js\":\"64564f2df9f0c2dd\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"19ab277f95e0f56e\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"66baffff9eeaeb66\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"840a7289f2b911fe\",\"/knowledge-medium/src/utils/platform.js\":\"8b1ca2f67d09aca5\",\"/knowledge-medium/src/utils/pluralize.js\":\"fd0de2cf45cc937e\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"5e92041238d9cf7c\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"7db33bc721b1e641\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"a6a92f4a988aa16f\",\"/knowledge-medium/src/utils/react.js\":\"6e85934c715326a4\",\"/knowledge-medium/src/utils/relativeDate.js\":\"1c02cad93225b93d\",\"/knowledge-medium/src/utils/relativeTime.js\":\"12281df28f776b97\",\"/knowledge-medium/src/utils/renderScope.js\":\"b62242f049fd416c\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"547aceb61c679edd\",\"/knowledge-medium/src/utils/routing.js\":\"08c047e1ff046c17\",\"/knowledge-medium/src/utils/safeMode.js\":\"d2b0c1bf8e4c213b\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"6b7c606df3bed3ee\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"597d6e6c9032af8b\",\"/knowledge-medium/src/utils/selection.js\":\"548b8de892c9a79d\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"c5123f7423c6ded1\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"1a7e3dd85831a1a1\",\"/knowledge-medium/src/utils/state.js\":\"b0641d911ea35be3\",\"/knowledge-medium/src/utils/string.js\":\"1d0d98455c3cca5a\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"3d73d74fef115863\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"1a9b9127ab02b45d\",\"/knowledge-medium/src/utils/toast.js\":\"92181d617ff36e52\",\"/knowledge-medium/src/utils/toggleStore.js\":\"d252ac91fca8a68a\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"8a31dfea21101951\",\"/knowledge-medium/src/utils/userActivity.js\":\"5096d7ea799032a0\",\"/knowledge-medium/src/utils/viewTransition.js\":\"d0e459fd52c31184\",\"/knowledge-medium/src/utils/viewport.js\":\"18f907ff2a87602a\",\"/knowledge-medium/src/utils/webLock.js\":\"22e876e8503439b4\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"befc3a6276ac9ddb\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"ef5df662eb72e7bf\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"439cda885f8181df\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"27398dc7168f767a\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"68d6d59f59bb80c2\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"b902bfd34be8f3f0\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"2f994b9145d22598\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"1788156da896ab94\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"f050b290557ed396\",\"/knowledge-medium/src/vendor/react-dom.js\":\"0f2db4eb5f7dfa20\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"3c1afa5c163d5607\",\"/knowledge-medium/src/vendor/react.js\":\"fe0b6a5b9e88c8b1\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

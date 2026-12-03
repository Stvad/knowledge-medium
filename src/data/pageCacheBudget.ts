/**
 * The local database's page-cache budget and its split between connections,
 * for the app (`repoProvider.ts`) and the materialization benchmarks alike.
 *
 * SQLite's default 2000 pages (~8 MB) leaves every cold page a synchronous OPFS
 * read on the worker thread, so a page-open's load + ancestors + children +
 * backlinks queries all serialise behind cold-page I/O. The budget is TOTAL,
 * not per connection.
 */
export const TOTAL_PAGE_CACHE_KB = 262144

/** The writer's share of the budget when readers sit beside it. SQLite discards
 *  a connection's whole page cache when another connection has committed, so a
 *  reader keeps nothing across a write, while the writer's cache survives its
 *  own commits, the shared sync worker's included (it writes through this
 *  connection). Fixed rather than raised only for a bulk load: a WebAssembly
 *  heap never shrinks, so a writer grown for a load plus a reader grown after
 *  it would hold more than the budget. */
export const WRITER_PAGE_CACHE_SHARE = 0.75

/** `cache_size` in KiB for the writer and for each of `readers` readers. */
export const pageCacheKb = (
  readers: number,
  totalKb = TOTAL_PAGE_CACHE_KB,
  writerShare = WRITER_PAGE_CACHE_SHARE,
): {writer: number, reader: number} => readers === 0
  ? {writer: totalKb, reader: 0}
  : {writer: Math.floor(totalKb * writerShare), reader: Math.floor(totalKb * (1 - writerShare) / readers)}

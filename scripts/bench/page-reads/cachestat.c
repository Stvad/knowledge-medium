#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1
/* km_cache_stat(op): this connection's cumulative page-cache counter
   (sqlite3_db_status), for the materialization page-read probe.
   op: 1 miss, 2 write. */
static void cacheStat(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  int op = sqlite3_value_int(argv[0]);
  int cur = 0, hi = 0;
  (void)argc;
  if (op != 1 && op != 2) { sqlite3_result_error(ctx, "op must be 1 (miss) or 2 (write)", -1); return; }
  sqlite3_db_status(sqlite3_context_db_handle(ctx),
    op == 1 ? SQLITE_DBSTATUS_CACHE_MISS : SQLITE_DBSTATUS_CACHE_WRITE, &cur, &hi, 0);
  sqlite3_result_int64(ctx, cur);
}
#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_cachestat_init(sqlite3 *db, char **err, const sqlite3_api_routines *api) {
  (void)err;
  SQLITE_EXTENSION_INIT2(api);
  return sqlite3_create_function(db, "km_cache_stat", 1, SQLITE_UTF8, 0, cacheStat, 0, 0);
}

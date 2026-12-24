#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1
#include <string.h>
/* km_stmt_work(sql): what this connection's prepared statement with exactly
   this text did since the last call, as a JSON array, and resets it:
   [virtual machine steps, rows stepped by full table scans, sorts, rows put
   into automatic indexes]. NULL when no such statement is prepared. */
static void stmtWork(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  const char *sql = (const char *)sqlite3_value_text(argv[0]);
  sqlite3_stmt *stmt = 0;
  (void)argc;
  while (sql && (stmt = sqlite3_next_stmt(sqlite3_context_db_handle(ctx), stmt))) {
    const char *text = sqlite3_sql(stmt);
    if (!text || strcmp(text, sql) != 0) continue;
    char *json = sqlite3_mprintf("[%d,%d,%d,%d]",
      sqlite3_stmt_status(stmt, SQLITE_STMTSTATUS_VM_STEP, 1),
      sqlite3_stmt_status(stmt, SQLITE_STMTSTATUS_FULLSCAN_STEP, 1),
      sqlite3_stmt_status(stmt, SQLITE_STMTSTATUS_SORT, 1),
      sqlite3_stmt_status(stmt, SQLITE_STMTSTATUS_AUTOINDEX, 1));
    sqlite3_result_text(ctx, json, -1, sqlite3_free);
    return;
  }
}
#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_stmtwork_init(sqlite3 *db, char **err, const sqlite3_api_routines *api) {
  (void)err;
  SQLITE_EXTENSION_INIT2(api);
  return sqlite3_create_function(db, "km_stmt_work", 1, SQLITE_UTF8, 0, stmtWork, 0, 0);
}
